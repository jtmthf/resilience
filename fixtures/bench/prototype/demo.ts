// Run with node demo.ts. Every scenario checks the state it prints.
import { strict as assert } from 'node:assert'
import { Semaphore } from '@resiliencejs/core'
import { Cause, Context, Effect, Exit } from 'effect'
import { effectRun, promiseRun } from './adapters.ts'
import { Attempts, driver, Expired, nested, type Variant } from './kernel.ts'

class Catalog extends Context.Service<Catalog, { read: Effect.Effect<number, 'offline'> }>()(
  'Catalog',
) {}
function read(variant: Variant) {
  const work = Effect.flatMap(Catalog, (service) => service.read)
  return effectRun({ variant, plan: nested }, work).pipe(
    Effect.catchIf(
      (error): error is 'offline' => error === 'offline',
      () => Effect.succeed(null),
    ),
  )
}
type Equal<A, B> = [A, B] extends [B, A] ? true : false
type Read = ReturnType<typeof read>
const inferred: [
  Equal<Effect.Success<Read>, number | null>,
  Equal<Effect.Error<Read>, Expired>,
  Equal<Effect.Services<Read>, Catalog>,
] = [true, true, true]
console.log('Fallback retains value, error and service types', inferred)

async function native(variant: Variant) {
  let calls = 0
  const fallback = read(variant).pipe(
    Effect.provideService(Catalog, {
      read: Effect.suspend(() => {
        calls++
        return Effect.fail('offline' as const)
      }),
    }),
  )
  assert.equal(await Effect.runPromise(fallback), null)
  assert.equal(calls, 3)
  let defects = 0
  const defect = Effect.suspend(() => {
    defects++
    return Effect.die('unexpected')
  })
  const exit = await Effect.runPromiseExit(effectRun({ variant, plan: nested }, defect))
  assert.ok(Exit.isFailure(exit) && Cause.hasDies(exit.cause))
  assert.equal(defects, 1)
  console.log(variant, { fallbackAfter: calls, defects })
}

async function outstanding(variant: Variant) {
  const gate = new Semaphore(1)
  const history = new Attempts()
  const transport = Promise.withResolvers<number>()
  const ready = Promise.withResolvers<void>()
  const work = Effect.promise(() => {
    const done = history.reserve()
    assert.ok(done)
    const permit = gate.tryAcquire()
    assert.ok(permit)
    ready.resolve()
    // The transport ignores interruption. Attach cleanup to its actual completion.
    return transport.promise.finally(() => {
      done()
      permit.release()
    })
  })
  const controller = new AbortController()
  const running = Effect.runPromiseExit(effectRun({ variant, plan: nested }, work), {
    signal: controller.signal,
  })
  await ready.promise
  controller.abort()
  const exit = await running
  assert.ok(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause))
  assert.equal(history.reserve(), undefined)
  assert.equal(gate.available, 0)
  const waiting = new AbortController()
  const abandoned = gate.acquire({ signal: waiting.signal })
  waiting.abort()
  await assert.rejects(abandoned)
  let entered = false
  const next = gate.run(() =>
    promiseRun({ variant, plan: nested }, () => {
      entered = true
      return Promise.resolve(2)
    }),
  )
  assert.equal(entered, false)
  console.log(variant, {
    interrupted: true,
    outstanding: history.outstanding,
    available: gate.available,
    entered,
  })
  transport.resolve(1)
  assert.equal(await next, 2)
  assert.equal(gate.available, 1)
  assert.equal(history.outstanding, false)
  assert.equal(history.calls, 1)
  console.log(variant, { outstanding: history.outstanding, available: gate.available, entered })
}

async function deadlines(variant: Variant) {
  const options = { variant, plan: { ...nested, deadline: 20, backoff: 100 } }
  let promises = 0
  await assert.rejects(
    promiseRun(options, () => {
      promises++
      return Promise.reject('offline')
    }),
    Expired,
  )
  let effects = 0
  const result = await Effect.runPromise(
    Effect.flip(
      effectRun(
        options,
        Effect.suspend(() => {
          effects++
          return Effect.fail('offline')
        }),
      ),
    ),
  )
  assert.ok(result instanceof Expired)
  assert.deepEqual([promises, effects], [1, 1])
  const timed = { variant, plan: { ...nested, timeout: 5 } }
  await assert.rejects(
    promiseRun(timed, () => new Promise<never>(() => {})),
    Expired,
  )
  assert.ok(
    (await Effect.runPromise(Effect.flip(effectRun(timed, Effect.never)))) instanceof Expired,
  )
  if (variant !== 'C') {
    let time = 0
    const machine = driver(variant, { plan: options.plan, now: () => time })
    machine.next()
    time = 20
    const last = machine.next({ ok: true, value: 1 })
    assert.ok(last.done && !last.value.ok && last.value.error instanceof Expired)
  }
  console.log(variant, { callsBeforeDeadline: [promises, effects], attemptTimeout: true })
}

for (const variant of ['A', 'B', 'C'] as const) {
  await native(variant)
  await outstanding(variant)
  await deadlines(variant)
}

// Promise API interoperability. Use run so that an interrupt between grant
// and fiber resumption cannot strand a permit in an abandoned acquire result.
async function handoff(variant: Variant) {
  const gate = new Semaphore(1)
  const owner = gate.tryAcquire()
  assert.ok(owner)
  let calls = 0
  const queued = Promise.withResolvers<void>()
  const work = Effect.tryPromise({
    try(signal) {
      const result = gate.run(
        () => {
          calls++
          return 42
        },
        { signal },
      )
      queued.resolve()
      return result
    },
    catch: () => 'rejected' as const,
  })
  const stop = new AbortController()
  const done = Effect.runPromiseExit(effectRun({ variant, plan: nested }, work), {
    signal: stop.signal,
  })
  await queued.promise
  assert.equal(gate.pending, 1)
  stop.abort()
  owner.release()
  const result = await done
  assert.ok(Exit.isFailure(result) && Cause.hasInterruptsOnly(result.cause))
  assert.equal(gate.available, 1)
  assert.equal(calls, 0)
  console.log(variant, { interruptedWaiterCalls: calls, available: gate.available })
}

// A counterexample to treating stream termination as the whole outcome.
// This simulates deliveries, without implementing a stream protocol.
async function deliveries(variant: Variant) {
  const seen: string[] = []
  let attempt = 0
  await promiseRun({ variant, plan: nested }, async () => {
    seen.push('A', 'B')
    if (++attempt === 1) throw Error('disconnected')
    seen.push('C')
  })
  assert.deepEqual(seen, ['A', 'B', 'A', 'B', 'C'])
  console.log(variant, { deliveredBeforeAndAfterRetry: seen })
}
for (const variant of ['A', 'B', 'C'] as const) {
  await handoff(variant)
  await deliveries(variant)
}
