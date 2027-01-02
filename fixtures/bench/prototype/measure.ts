import { strict as assert } from 'node:assert'
import {
  compose,
  deadline,
  immediate,
  readOnly,
  retry,
  timeout,
  Semaphore,
} from '@resiliencejs/core'
import { Effect, Exit, Cause } from 'effect'
import { measure } from 'mitata'
import { promiseRun, effectRun } from './adapters.ts'
import { composedEffect, composedPromise } from './composed-adapters.ts'
import { bound, retry as portableRetry, type Outcome, type Policy } from './composition.ts'
import { guard, UnsafeRepeat } from './native-effect.ts'
import { single, nested } from './kernel.ts'
const [, , name, scenario] = process.argv
if (!name || !scenario) throw Error('expected adapter and scenario')
const variant = name.slice(-1)
if (
  variant !== 'A' &&
  variant !== 'B' &&
  variant !== 'C' &&
  name !== 'core' &&
  !['PX', 'EX', 'EN', 'EU'].includes(name)
)
  throw Error(name)
const plan = scenario === 'single' ? single : nested
const options = {
  variant: variant === 'A' || variant === 'B' ? variant : ('C' as const),
  plan,
} as const
const retryPolicy = retry({ schedule: immediate() })
const policy =
  scenario === 'single' ? retryPolicy : compose(deadline('5s'), retryPolicy, timeout('1s'))
const semantics = readOnly()
const failure = new Error('again')
let calls = 0
const count = scenario === 'retry' ? 3 : 1
function work() {
  calls++
  return calls % count === 0 ? Promise.resolve(42) : Promise.reject(failure)
}
const native = Effect.suspend(() => {
  calls++
  return calls % count === 0 ? Effect.succeed(42) : Effect.fail(failure)
})
const layers: Policy<number, unknown>[] = [portableRetry({ calls: 3 })]
if (scenario !== 'single') {
  layers.unshift(bound('deadline', 5000))
  layers.push(bound('timeout', 1000))
}
const cross = { semantics, layers }
function unwrap(result: Outcome<number, unknown>) {
  if (result.kind === 'success') return result.value
  throw Error('unexpected ' + result.kind)
}
const composed = Effect.map(
  composedEffect<number, unknown, never>(cross, () => native),
  unwrap,
)
function schedule<E>(attempt: Effect.Effect<number, E>) {
  const timed = scenario === 'single' ? attempt : Effect.timeout(attempt, 1000)
  const retried = Effect.retry(timed, { times: 2, while: (e) => !(e instanceof UnsafeRepeat) })
  return scenario === 'single' ? retried : Effect.timeout(retried, 5000)
}
const unguarded = schedule(native)
const guarded = guard({ semantics }, () => native)(({ attempt }) => schedule(attempt))
const program = effectRun(options, native)
function run() {
  if (name === 'EN') return Effect.runPromise(guarded)
  if (name === 'EU') return Effect.runPromise(unguarded)
  if (name === 'PX') return composedPromise(cross, work).outcome.then(unwrap)
  if (name === 'EX') return Effect.runPromise(composed)
  if (name === 'core') return policy.execute(work, { semantics })
  if (name?.startsWith('E')) return Effect.runPromise(program)
  return promiseRun(options, work)
}
const pending = Effect.suspend(() => {
  calls++
  return Effect.never
})
const stopProgram = effectRun(options, pending)
function hanging(signal: AbortSignal) {
  calls++
  return new Promise<number>((_, reject) => {
    signal.addEventListener(
      'abort',
      () => {
        reject(signal.reason)
      },
      { once: true },
    )
  })
}
async function cancel() {
  if (['EX', 'PX', 'EN', 'EU'].includes(name ?? '')) throw Error('use explore.ts for interruption')
  const controller = new AbortController()
  const signal = controller.signal
  if (name?.startsWith('E')) {
    const result = Effect.runPromiseExit(stopProgram, { signal })
    controller.abort()
    const exit = await result
    if (Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)) return 42
    throw Error('unexpected exit')
  }
  const result =
    name === 'core'
      ? policy.execute((ctx) => hanging(ctx.signal), { semantics, signal })
      : promiseRun({ ...options, signal }, hanging)
  controller.abort()
  try {
    await result
  } catch (error) {
    if (error === signal.reason) return 42
    throw error
  }
  throw Error('unexpected success')
}
const gate = new Semaphore(2)
async function contended() {
  const permit = await gate.acquire()
  try {
    return await run()
  } finally {
    permit.release()
  }
}
const concurrent = scenario === 'contended' ? 16 : 1
async function batch() {
  return Promise.all(Array.from({ length: concurrent }, contended))
}
const sequential = scenario === 'cancel' ? cancel : run
const operation = concurrent === 1 ? sequential : batch
assert.deepEqual(
  await operation(),
  concurrent === 1 ? 42 : Array.from({ length: concurrent }, () => 42),
)
assert.equal(calls, count * concurrent)
const timing = await measure(operation, { min_cpu_time: 300e6 })
const allocation = await measure(operation, {
  min_cpu_time: 150e6,
  heap: () => process.memoryUsage().heapUsed,
  batch_samples: 16,
})
if (!allocation.heap) throw Error('heap')
console.log(
  JSON.stringify([
    name,
    scenario,
    timing.avg / concurrent / 1000,
    allocation.heap.avg / concurrent,
  ]),
)
