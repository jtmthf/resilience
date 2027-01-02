import assert from 'node:assert/strict'
import { Cause, Context, Effect, Exit, Schedule } from 'effect'
import { idempotent, keyedIdempotent, nonIdempotent, readOnly } from '@resiliencejs/core'
import { guard, transport, UnsafeRepeat } from './native-effect.ts'

class Catalog extends Context.Service<Catalog, { lookup: Effect.Effect<number, 'offline'> }>()(
  'Catalog',
) {}
const lookup = guard({ semantics: readOnly() }, () =>
  Effect.flatMap(Catalog, (service) => service.lookup),
)
const read = lookup(({ attempt }) =>
  Effect.retry(attempt, {
    schedule: Schedule.recurs(2),
    while: (error) => error === 'offline',
  }),
)
type Equal<A, B> = [A, B] extends [B, A] ? true : false
const types: [
  Equal<Effect.Success<typeof read>, number>,
  Equal<Effect.Error<typeof read>, 'offline' | UnsafeRepeat>,
  Equal<Effect.Services<typeof read>, Catalog>,
] = [true, true, true]
let reads = 0
const catalog = Effect.suspend(() =>
  ++reads === 3 ? Effect.succeed(42) : Effect.fail('offline' as const),
)
assert.equal(await Effect.runPromise(Effect.provideService(read, Catalog, { lookup: catalog })), 42)
assert.equal(reads, 3)
console.log('Native schedule, success/error/service types', reads, types)

const write = nonIdempotent()
const retries = { times: 2, while: (error: unknown) => !(error instanceof UnsafeRepeat) }
for (const certainty of ['unknown', 'completed', 'not-completed'] as const) {
  let calls = 0
  const submit = guard({ semantics: write, classify: () => certainty }, () =>
    Effect.suspend(() => (++calls === 1 ? Effect.fail('connection lost') : Effect.succeed(99))),
  )
  const outcome = await Effect.runPromiseExit(
    submit(({ attempt }) => Effect.retry(attempt, retries)),
  )
  if (certainty === 'not-completed') {
    assert.ok(Exit.isSuccess(outcome) && outcome.value === 99)
    assert.equal(calls, 2)
  } else {
    assert.ok(Exit.isFailure(outcome))
    const denial = Cause.findErrorOption(outcome.cause)
    assert.ok(denial._tag === 'Some' && denial.value instanceof UnsafeRepeat)
    assert.equal(
      denial.value.reason,
      certainty === 'unknown' ? 'unknown-completion' : 'prior-completion',
    )
    assert.equal(calls, 1)
  }
  console.log(certainty, calls, 'submissions')
}

const keys: (string | undefined)[] = []
const charge = guard({ semantics: keyedIdempotent('order') }, ({ key, number }) => {
  keys.push(key)
  return number === 1 ? Effect.fail('lost') : Effect.succeed(1)
})
const pay = charge(({ attempt }) => Effect.retry(attempt, retries))
await Effect.runPromise(Effect.all([pay, pay], { concurrency: 'unbounded' }))
assert.deepEqual(keys, ['order', 'order', 'order', 'order'])
const mismatch = guard(
  {
    semantics: keyedIdempotent('new'),
    previous: [{ key: 'old', status: 'settled', completionCertainty: 'unknown' }],
  },
  () => Effect.die('unexpected invocation'),
)
assert.equal(
  (await Effect.runPromise(mismatch(({ attempt }) => Effect.flip(attempt)))).reason,
  'key-mismatch',
)
console.log('Independent runs reused the declared key and rejected mismatched evidence')

for (const semantics of [idempotent(), readOnly()]) {
  let calls = 0
  const race = guard({ semantics }, () =>
    Effect.suspend(() => {
      calls++
      return Effect.as(Effect.sleep(20), 42)
    }),
  )
  const pair = await Effect.runPromise(
    race(({ attempt }) =>
      Effect.all([Effect.result(attempt), Effect.result(attempt)], { concurrency: 'unbounded' }),
    ),
  )
  const blocked = pair.flatMap((r) => (r._tag === 'Failure' ? [r.failure.reason] : []))
  assert.equal(calls, semantics.kind === 'read-only' ? 2 : 1)
  assert.deepEqual(blocked, calls === 1 ? ['unsafe-overlap'] : [])
  console.log(semantics.kind, 'concurrent calls', calls, blocked)
}

// A timed-out request ignores its abort signal. Only its original receipt
// can resolve the uncertainty. Force delivery after observing the refusal.
const receipt = Promise.withResolvers<number>()
const events: string[] = []
const payment = guard<number, unknown, never>(
  { semantics: write, observe: (e) => events.push(e) },
  (attempt) => transport(attempt, () => receipt.promise),
)
const late = payment(({ attempt, drain }) =>
  Effect.gen(function* () {
    const first = yield* Effect.flip(Effect.timeout(attempt, 10))
    assert.ok(Cause.isTimeoutError(first))
    const second = yield* Effect.flip(attempt)
    assert.ok(second instanceof UnsafeRepeat)
    assert.equal(second.reason, 'unsafe-overlap')
    receipt.resolve(123)
    const actual = yield* drain
    assert.deepEqual(actual, { kind: 'success', value: 123 })
    const third = yield* Effect.flip(attempt)
    assert.ok(third instanceof UnsafeRepeat)
    assert.equal(third.reason, 'prior-completion')
    return actual
  }),
)
await Effect.runPromise(Effect.timeout(late, 1000))
assert.deepEqual(events, [
  'started 1',
  'blocked unsafe-overlap',
  'settled 1 completed',
  'blocked prior-completion',
])
console.log('Late receipt', events)

let attempts = 0
const defect = guard({ semantics: readOnly() }, () => {
  attempts++
  return Effect.die('defect')
})
const crash = await Effect.runPromiseExit(defect(({ attempt }) => Effect.retry(attempt, retries)))
assert.ok(Exit.isFailure(crash) && Cause.hasDies(crash.cause))
assert.equal(attempts, 1)
const escaped = await Effect.runPromise(defect(({ attempt }) => Effect.succeed(attempt)))
const closed = await Effect.runPromiseExit(escaped)
assert.ok(Exit.isFailure(closed) && Cause.hasInterruptsOnly(closed.cause))
assert.equal(attempts, 1)
console.log('Defects escape retry. Closed operations refuse escaped attempts.')

const stop = new AbortController()
const started = Promise.withResolvers<void>()
const stopped: string[] = []
const hanging = guard({ semantics: write, observe: (event) => stopped.push(event) }, () =>
  Effect.suspend(() => {
    started.resolve()
    return Effect.never
  }),
)
const interrupted = Effect.runPromiseExit(
  hanging(({ attempt }) => Effect.retry(attempt, retries)),
  { signal: stop.signal },
)
await started.promise
stop.abort()
const exit = await interrupted
assert.ok(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause))
assert.deepEqual(stopped, ['started 1', 'settled 1 unknown'])
console.log('Interrupted native work', stopped)

// The scope boundary matters. Retrying the entire wrapper creates a new intent.
let submissions = 0
const offline = guard({ semantics: write }, () =>
  Effect.suspend(() => {
    submissions++
    return Effect.fail('offline' as const)
  }),
)
const inside = offline(({ attempt }) => Effect.retry(attempt, retries))
const refusal = await Effect.runPromise(Effect.flip(inside))
assert.ok(refusal instanceof UnsafeRepeat)
assert.equal(submissions, 1)
const outside = Effect.retry(
  offline(({ attempt }) => attempt),
  { times: 1 },
)
assert.equal(await Effect.runPromise(Effect.flip(outside)), 'offline')
assert.equal(submissions, 3)
console.log('Simulated unsafe write: inside guard 1 call, outside guard 2 calls')
