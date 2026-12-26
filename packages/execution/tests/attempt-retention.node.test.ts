/// <reference types="node" />
import { setFlagsFromString } from 'node:v8'
import { runInNewContext } from 'node:vm'
import { expect, it } from 'vitest'
import { Deadline, Duration } from '@resilience/time'
import { createVirtualClock } from '@resilience/time/testing'
import { compose, definePolicy, type OperationSemantics } from '../src/index.js'

setFlagsFromString('--expose-gc')
const collectGarbage = runInNewContext('gc') as () => void

const ATTEMPTS = 500
const second = Duration.seconds(1)
const readOnly: OperationSemantics = { kind: 'read-only' }
const passThrough = definePolicy({ name: 'pass through', wrap: (_context, next) => next() })

/** Counts the tracked objects that something still holds. */
function createTracker() {
  const references: WeakRef<object>[] = []
  return {
    track: <T extends object>(value: T): T => {
      references.push(new WeakRef(value))
      return value
    },
    countRetained: async (): Promise<number> => {
      // A WeakRef keeps its target alive until the current job ends.
      await new Promise((resolve) => {
        setImmediate(resolve)
      })
      collectGarbage()
      return references.filter((reference) => reference.deref() !== undefined).length
    },
  }
}

it('releases delivered results while the operation continues', async () => {
  for (const failing of [false, true]) {
    const { track, countRetained } = createTracker()
    const time = createVirtualClock()
    let retained = Number.NaN
    const repeating = definePolicy({
      name: 'repeating',
      async wrap(_context, next) {
        for (let index = 0; index < ATTEMPTS; index++) await next()
        retained = await countRetained()
        return next()
      },
    })
    // Interrupting this call would abandon every result delivered beneath it.
    const bounded = definePolicy({
      name: 'bounded',
      wrap: (_context, next) => next({ deadline: Deadline.after(second, time) }),
    })
    await compose(bounded, repeating, passThrough).executeOutcome(
      async () => {
        const result = track(new Error('result'))
        if (failing) throw result
        return result
      },
      { semantics: readOnly, runtime: { time } },
    )
    // The interruptible call can still report one of its results.
    expect(retained).toBeLessThanOrEqual(2)
  }
})

it('keeps only the result a later wait would report when abandoned attempts finish', async () => {
  const { track, countRetained } = createTracker()
  const time = createVirtualClock()
  let retained = Number.NaN
  const impatient = definePolicy({
    name: 'impatient',
    async wrap(_context, next) {
      for (let index = 0; index < ATTEMPTS; index++) {
        const controller = new AbortController()
        const call = next({ signal: controller.signal })
        controller.abort()
        await call
        await time.sleep(second)
      }
      retained = await countRetained()
      const late = await next.waitForOutstanding()
      return late ?? next()
    },
  })
  const handle = compose(impatient).start(
    async ({ attempt }) => {
      await time.sleep(Duration.milliseconds(1))
      return track({ number: attempt.number })
    },
    { semantics: readOnly, runtime: { time } },
  )
  await time.advanceByAsync(Duration.seconds(ATTEMPTS))
  const outcome = await handle.outcome
  expect(outcome.kind === 'success' && outcome.value).toEqual({ number: 1 })
  expect(retained).toBeLessThanOrEqual(2)
})

it('releases interrupted waits while the attempt they waited for is outstanding', async () => {
  const { track, countRetained } = createTracker()
  const time = createVirtualClock()
  let retained = Number.NaN
  const stuck = Promise.withResolvers<string>()
  const waiting = definePolicy({
    name: 'waiting',
    async wrap(_context, next) {
      await next({ deadline: Deadline.after(second, time) })
      for (let index = 0; index < ATTEMPTS; index++) {
        const controller = new AbortController()
        track(controller.signal)
        const wait = next.waitForOutstanding({ signal: controller.signal })
        await Promise.resolve()
        controller.abort()
        track((await wait) ?? {})
      }
      retained = await countRetained()
      stuck.resolve('late')
      return (await next.waitForOutstanding()) ?? next()
    },
  })
  const handle = compose(waiting).start(() => stuck.promise, { runtime: { time } })
  await time.advanceByAsync(second)
  const outcome = await handle.outcome
  expect(outcome.kind === 'success' && outcome.value).toBe('late')
  expect(retained).toBeLessThanOrEqual(2)
})

it('checks eligibility at a cost that does not grow with finished attempts', async () => {
  const samples: number[] = []
  const repeating = definePolicy({
    name: 'repeating',
    async wrap(_context, next) {
      for (let sample = 0; sample < 100; sample++) {
        const startedAt = performance.now()
        for (let index = 0; index < 100; index++) {
          await next()
          next.checkRepetition()
        }
        samples.push(performance.now() - startedAt)
      }
      return next()
    },
  })
  await compose(repeating).execute(() => 'done', { semantics: readOnly })
  // Medians discount pauses from garbage collection and other processes.
  const median = (values: readonly number[]) =>
    [...values].sort((left, right) => left - right)[Math.floor(values.length / 2)] ?? Number.NaN
  const early = median(samples.slice(0, 10))
  const late = median(samples.slice(-10))
  // Rescanning every earlier attempt would make the late samples many times slower.
  expect(late / early).toBeLessThan(3)
})
