import { History, type Attempt, type Settings } from './reservation.ts'
// Run with node explore.ts after building @resiliencejs/core.
import * as sdk from '@resiliencejs/core'
import assert from 'node:assert/strict'
import { setTimeout as sleep } from 'node:timers/promises'
import { Effect, Exit, Cause } from 'effect'
import {
  checkRepetition,
  idempotent,
  keyedIdempotent,
  nonIdempotent,
  readOnly,
  type AttemptEvidence,
} from '../../../packages/execution/dist/index.js'
import { composedEffect, composedPromise } from './composed-adapters.ts'
import { bound, retry, done, fallback, type Outcome, type Policy } from './composition.ts'

type Layer = Policy<number, unknown>
type Answer = Outcome<number, unknown>
type Config = Settings<number, unknown> & { layers: Layer[] }
type Work = (attempt: Attempt<number, unknown>) => Promise<number>
const value = (n: number): Answer => ({ kind: 'success', value: n })
const fail = () => Promise.reject('offline')
const twice: Layer = {
  open: () => ({ kind: 'next', resume: () => ({ kind: 'next', resume: done }) }),
}
const together: Layer = {
  open: () => ({
    kind: 'parallel',
    resume: (results) => {
      const [first, second] = results
      assert.ok(first && second)
      return done(second.kind === 'blocked' ? second : first)
    },
  }),
}
const branch: Layer = {
  open: (ctx) => ({
    kind: 'next',
    through: ctx.history.count === 0 ? [fallback(9)] : [],
    resume: done,
  }),
}
const attemptLimit = bound<number, unknown>('timeout', 10)
const repeat = retry<number, unknown>({ calls: 2 })
const read = readOnly()
const write = nonIdempotent()

// A Promise-backed transport must publish its eventual settlement separately.
// Native Effect operations are exercised below without this bridge.
function tracked(work: Work) {
  return (attempt: Attempt<number, unknown>) =>
    Effect.tryPromise({
      try() {
        const finish = attempt.external()
        let result: Promise<number>
        try {
          result = work(attempt)
        } catch (error) {
          finish({ kind: 'failure', error })
          throw error
        }
        void result.then(
          (v) => finish({ kind: 'success', value: v }),
          (error: unknown) => finish({ kind: 'failure', error }),
        )
        return result
      },
      catch: (error) => error,
    })
}
type Runner = (settings: Config, work: Work) => Promise<Answer>
const promise: Runner = (settings, work) => composedPromise(settings, work).outcome
const effect: Runner = (settings, work) =>
  Effect.runPromise(composedEffect(settings, tracked(work)))

async function ordering(run: Runner) {
  let calls = 0
  const work = () => {
    calls++
    return fail()
  }
  const execute = (layers: Layer[]) => run({ layers, semantics: read }, work)
  assert.deepEqual(await execute([fallback(7), repeat]), value(7))
  assert.equal(calls, 2)
  calls = 0
  assert.deepEqual(await execute([repeat, fallback(7)]), value(7))
  assert.equal(calls, 1)
  assert.deepEqual(await execute([repeat, branch]), value(9))
  calls = 0
  assert.deepEqual(await execute([repeat, repeat]), { kind: 'failure', error: 'offline' })
  assert.equal(calls, 4)
  calls = 0
  assert.deepEqual(await execute([]), { kind: 'failure', error: 'offline' })
  assert.equal(calls, 1)
  for (const outer of [true, false]) {
    let invoked = 0
    const retrySlow = retry<number, unknown>({ calls: 2, delay: 35 })
    const layers = outer ? [attemptLimit, retrySlow] : [retrySlow, attemptLimit]
    const result = await run({ semantics: read, layers }, () => {
      invoked++
      return invoked === 1 ? fail() : Promise.resolve(8)
    })
    assert.deepEqual(result, outer ? { kind: 'timeout' } : value(8))
    assert.equal(invoked, outer ? 1 : 2)
  }
  console.log(run.name, 'fallback order 2/1, nested retry 4, timeout order 1/2')
}

async function safety(run: Runner) {
  for (const policy of [twice, repeat]) {
    for (const certainty of ['unknown', 'completed', 'not-completed'] as const) {
      let calls = 0
      const result = await run(
        { semantics: write, layers: [policy], classify: () => certainty },
        () => {
          calls++
          return calls === 1 ? fail() : Promise.resolve(42)
        },
      )
      const reason = certainty === 'completed' ? 'prior-completion' : 'unknown-completion'
      assert.deepEqual(
        result,
        certainty === 'not-completed' ? value(42) : { kind: 'blocked', reason },
      )
      assert.equal(calls, certainty === 'not-completed' ? 2 : 1)
    }
  }
  let calls = 0
  const previous: AttemptEvidence[] = [
    { status: 'settled', completionCertainty: 'unknown', key: 'old' },
  ]
  const keyed = keyedIdempotent('pay')
  const mismatch = await run({ layers: [], semantics: keyed, previous }, async () => ++calls)
  assert.deepEqual(mismatch, { kind: 'blocked', reason: 'key-mismatch' })
  assert.equal(calls, 0)
  const keys: (string | undefined)[] = []
  const safe = await run({ layers: [repeat], semantics: keyed }, (attempt) => {
    keys.push(attempt.key)
    return attempt.number === 1 ? fail() : Promise.resolve(42)
  })
  assert.deepEqual(safe, value(42))
  assert.deepEqual(keys, ['pay', 'pay'])
  for (const semantics of declarations) {
    let count = 0
    const pair = await run({ layers: [together], semantics }, async () => {
      count++
      await sleep(12)
      return 1
    })
    const allowed = checkRepetition({ semantics, attempts: [{ status: 'outstanding' }] }).eligible
    assert.equal(count, allowed ? 2 : 1)
    assert.deepEqual(pair, allowed ? value(1) : { kind: 'blocked', reason: 'unsafe-overlap' })
  }
  console.log(
    run.name,
    'all denial reasons, explicit non-completion, key reuse, 7 overlapping pairs',
  )
}
const declarations = [
  read,
  readOnly({ concurrencySafe: false }),
  write,
  idempotent(),
  idempotent({ concurrencySafe: true }),
  keyedIdempotent('pay'),
  keyedIdempotent('pay', { concurrencySafe: true }),
]

async function late(run: Runner) {
  for (const mode of ['block', 'recover', 'hide', 'retry', 'deadline'] as const) {
    const waiting = retry<number, unknown>({ calls: 2, wait: mode !== 'block' })
    const layers: Layer[] = [waiting, attemptLimit]
    if (mode === 'hide') layers.push(fallback(0))
    if (mode === 'deadline') layers.unshift(bound('deadline', 25))
    const events: string[] = []
    let calls = 0
    const payment = Promise.withResolvers<number>()
    const result = run(
      {
        layers,
        semantics: write,
        observe: (e) => events.push(e),
        classify: (r) => (r.kind === 'failure' ? 'not-completed' : 'completed'),
      },
      () => {
        calls++
        return calls === 1 ? payment.promise : Promise.resolve(17)
      },
    )
    if (mode === 'recover' || mode === 'hide' || mode === 'retry') {
      await sleep(40)
      assert.equal(calls, 1)
      if (mode === 'retry') payment.reject('not sent')
      else payment.resolve(13)
    }
    const answer = await result
    if (mode === 'recover') assert.deepEqual(answer, value(13))
    if (mode === 'hide') assert.deepEqual(answer, { kind: 'blocked', reason: 'prior-completion' })
    if (mode === 'retry') assert.deepEqual(answer, value(17))
    if (mode === 'block') assert.deepEqual(answer, { kind: 'blocked', reason: 'unsafe-overlap' })
    if (mode === 'deadline') assert.deepEqual(answer, { kind: 'timeout' })
    payment.resolve(13)
    await sleep(1)
    assert.equal(events.filter((e) => e.startsWith('settled')).length, calls)
    assert.equal(calls, mode === 'retry' ? 2 : 1)
    console.log(run.name, mode, answer, events)
  }
}

async function middleware() {
  let calls = 0
  const p = composedPromise<number>(
    {
      semantics: write,
      layers: [
        repeat,
        {
          wrap: async (next) => {
            await next()
            return next()
          },
        },
      ],
    },
    async () => ++calls,
  )
  assert.deepEqual(await p.outcome, { kind: 'blocked', reason: 'prior-completion' })
  assert.equal(calls, 1)
  const program = composedEffect<number, unknown, never>(
    {
      semantics: write,
      layers: [repeat, { wrap: (next) => Effect.flatMap(next(), () => next()) }],
    },
    () => Effect.sync(() => ++calls),
  )
  for (let i = 0; i < 2; i++)
    assert.deepEqual(await Effect.runPromise(program), {
      kind: 'blocked',
      reason: 'prior-completion',
    })
  assert.equal(calls, 3)
  const crash = composedEffect<number, unknown, never>({ semantics: read, layers: [repeat] }, () =>
    Effect.suspend(() => {
      calls++
      return Effect.die('boom')
    }),
  )
  const exit = await Effect.runPromiseExit(crash)
  assert.ok(Exit.isFailure(exit) && Cause.hasDies(exit.cause))
  assert.equal(calls, 4)
  console.log('Native double dispatch guarded, fresh histories across runs, defects escape')
}

function matrix() {
  const choices: AttemptEvidence[] = []
  for (const key of ['pay', 'old', undefined]) {
    choices.push({ status: 'outstanding', key })
    for (const completionCertainty of ['unknown', 'completed', 'not-completed'] as const)
      choices.push({ status: 'settled', key, completionCertainty })
  }
  let cases = 0
  for (const semantics of declarations) {
    for (const a of choices)
      for (const b of choices) {
        const previous = [a, b]
        const expected = checkRepetition({ semantics, attempts: previous })
        const history = new History({ semantics, previous })
        const ticket = history.reserve()
        if (expected.eligible) {
          assert.equal(ticket.kind, 'reserved')
          ticket.withdraw()
          assert.equal(history.live, 0)
        } else assert.deepEqual(ticket, { kind: 'blocked', reason: expected.reason })
        cases++
      }
  }
  console.log(cases, 'two-attempt histories agree with production safety decisions')
}
matrix()
for (const run of [promise, effect]) {
  await ordering(run)
  await safety(run)
  await late(run)
}
await middleware()

// Compare compact state with all physical attempts after every transition.
// Resolve in both orders, and try to deliver a second result to each ticket.
function transitions() {
  let checks = 0
  const certainties = ['completed', 'unknown', 'not-completed'] as const
  for (const semantics of declarations) {
    for (const a of certainties)
      for (const b of certainties)
        for (const reverse of [true, false]) {
          const answers = [a, b]
          const history = new History<number, unknown>({
            semantics,
            classify: (outcome) => {
              assert.equal(outcome.kind, 'success')
              return answers[outcome.value] ?? 'unknown'
            },
          })
          const attempts: AttemptEvidence[] = []
          function compare() {
            const expected = checkRepetition({ semantics, attempts })
            assert.equal(history.denial, expected.eligible ? undefined : expected.reason)
            assert.equal(history.live, attempts.filter((x) => x.status === 'outstanding').length)
            checks++
          }
          const pending = []
          for (let i = 0; i < 2; i++) {
            const ticket = history.reserve()
            if (ticket.kind === 'blocked') break
            attempts.push({ status: 'outstanding' })
            pending.push({ ticket, index: i })
            compare()
          }
          for (const { ticket, index } of reverse ? pending.reverse() : pending) {
            ticket.complete({ kind: 'success', value: index })
            ticket.complete({ kind: 'failure', error: 'duplicate' })
            attempts[index] = {
              status: 'settled',
              completionCertainty: answers[index] ?? 'unknown',
            }
            compare()
          }
          if (!history.denial) {
            const next = history.reserve()
            assert.equal(next.kind, 'reserved')
            next.withdraw()
            compare()
          }
        }
  }
  console.log(checks, 'live and compacted decisions match full evidence')
}
transitions()

function* orders<T>(items: readonly T[]): Generator<T[]> {
  if (!items.length) {
    yield []
    return
  }
  for (const [index, head] of items.entries()) {
    for (const rest of orders(items.toSpliced(index, 1))) yield [head, ...rest]
  }
}
async function parity() {
  const policies = [
    { core: sdk.retry({ maxAttempts: 2, schedule: sdk.immediate() }), layer: repeat },
    {
      core: sdk.retry({ maxAttempts: 3, schedule: sdk.immediate() }),
      layer: retry<number, unknown>({ calls: 3 }),
    },
    { core: sdk.fallback(7), layer: fallback<number, unknown>(7) },
    { core: sdk.fallback(9), layer: fallback<number, unknown>(9) },
    { core: sdk.timeout('1s'), layer: bound<number, unknown>('timeout', 1000) },
    { core: sdk.deadline('5s'), layer: bound<number, unknown>('deadline', 5000) },
  ]
  let count = 0
  const observed = new Set<string>()
  for (const order of orders(policies)) {
    const baseline = sdk.compose(...order.map((p) => p.core))
    let calls = 0
    const expected = await baseline.execute(
      async () => {
        calls++
        throw Error('offline')
      },
      { semantics: read },
    )
    observed.add(expected + '/' + calls)
    const settings = { semantics: read, layers: order.map((p) => p.layer) }
    for (const run of [promise, effect]) {
      let actual = 0
      const reply = await run(settings, () => {
        actual++
        return fail()
      })
      assert.deepEqual(reply, value(expected))
      assert.equal(actual, calls)
    }
    count++
  }
  console.log(count, 'policy orders agree with core on both adapters. Value/calls', observed)
}
await parity()

async function cancellation() {
  const controller = new AbortController()
  const events: string[] = []
  let calls = 0
  const neverInvoked = composedPromise<number>(
    {
      semantics: write,
      signal: controller.signal,
      layers: [twice],
      observe: (event) => {
        events.push(event)
        if (event === 'started 1') controller.abort()
      },
    },
    async () => ++calls,
  )
  await assert.rejects(neverInvoked.outcome)
  assert.equal(calls, 0)
  assert.equal(neverInvoked.history.live, 0)
  assert.deepEqual(events, ['started 1', 'settled 1 not-completed'])
  for (const adapter of ['promise', 'effect']) {
    const stop = new AbortController()
    const started = Promise.withResolvers<void>()
    const pending = Promise.withResolvers<number>()
    const finished = Promise.withResolvers<void>()
    const config: Config = {
      layers: [retry({ calls: 3, wait: true }), attemptLimit],
      semantics: write,
      observe: (event) => {
        if (event.startsWith('settled')) finished.resolve()
      },
    }
    let invoked = 0
    const transport = () => {
      invoked++
      started.resolve()
      return pending.promise
    }
    const outcome =
      adapter === 'effect'
        ? Effect.runPromiseExit(composedEffect(config, tracked(transport)), {
            signal: stop.signal,
          }).then((exit) => {
            assert.ok(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause))
          })
        : assert.rejects(composedPromise({ ...config, signal: stop.signal }, transport).outcome)
    await started.promise
    await sleep(35)
    stop.abort()
    await outcome
    pending.resolve(1)
    await finished.promise
    assert.equal(invoked, 1)
  }
  console.log('Cancellation before invocation and while draining never starts a replacement')
}
await cancellation()

async function escaped() {
  let calls = 0
  let later: (() => Promise<Answer>) | undefined
  const result = composedPromise<number>(
    {
      semantics: read,
      layers: [
        {
          wrap: async (next) => {
            later = next
            return value(5)
          },
        },
      ],
    },
    async () => ++calls,
  )
  assert.deepEqual(await result.outcome, value(5))
  assert.ok(later)
  await assert.rejects(later())
  let escapedProgram: Effect.Effect<Answer> | undefined
  const program = composedEffect<number, unknown, never>(
    {
      semantics: read,
      layers: [
        {
          wrap: (next) => {
            escapedProgram = next()
            return Effect.succeed(value(5))
          },
        },
      ],
    },
    () => Effect.sync(() => ++calls),
  )
  assert.deepEqual(await Effect.runPromise(program), value(5))
  assert.ok(escapedProgram)
  const exit = await Effect.runPromiseExit(escapedProgram)
  assert.ok(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause))
  assert.equal(calls, 0)
  console.log('Escaped native continuations cannot submit work after their scope closes')
}
await escaped()

for (const run of [promise, effect]) {
  let calls = 0
  const force: Layer = retry({ calls: 3, when: () => true })
  const completed = await run({ layers: [force], semantics: write }, async () => ++calls)
  assert.deepEqual(completed, { kind: 'blocked', reason: 'prior-completion' })
  assert.equal(calls, 1)
  const declined = await run(
    {
      layers: [force],
      semantics: write,
      classify: (r) => (r.kind === 'success' && r.value === 2 ? 'not-completed' : 'completed'),
    },
    async () => ++calls,
  )
  assert.deepEqual(declined, { kind: 'blocked', reason: 'prior-completion' })
  assert.equal(calls, 3)
  const uncertain = await run(
    {
      layers: [twice],
      semantics: write,
      classify: () => {
        throw Error('broken classifier')
      },
    },
    async () => ++calls,
  )
  assert.deepEqual(uncertain, { kind: 'blocked', reason: 'unknown-completion' })
  assert.equal(calls, 4)
  const closed = await run(
    { layers: [bound('deadline', 0), twice], semantics: read },
    async () => ++calls,
  )
  assert.deepEqual(closed, { kind: 'timeout' })
  assert.equal(calls, 4)
  console.log(run.name, 'forced repeats respect completion, classifier failure and expiry')
}
