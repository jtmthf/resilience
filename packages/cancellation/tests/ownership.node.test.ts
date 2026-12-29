/// <reference types="node" />
import { setFlagsFromString } from 'node:v8'
import { runInNewContext } from 'node:vm'
import { expect, it } from 'vitest'
import { Deadline, Duration, type TimeSource } from '@resiliencejs/time'
import { createVirtualClock } from '@resiliencejs/time/testing'
import { createCancellationScope } from '../src/index.js'

setFlagsFromString('--expose-gc')
const collectGarbage = runInNewContext('gc') as () => void

/** Counts the any() dependents Node.js records on a signal, which it drops only after GC. */
function dependents(signal: AbortSignal): number {
  const symbol = Object.getOwnPropertySymbols(signal).find(
    ({ description }) => description === 'kDependantSignals',
  )
  if (symbol === undefined) return 0
  return (signal as unknown as Record<symbol, Set<unknown> | undefined>)[symbol]?.size ?? 0
}

it('leaves nothing per finished scope on a live parent or external signal', () => {
  const control = new AbortController()
  const composed = [AbortSignal.any([control.signal]), AbortSignal.any([control.signal])]
  expect(dependents(control.signal)).toBe(composed.length)

  const external = new AbortController()
  const parent = createCancellationScope()
  for (let index = 0; index < 1_000; index += 1) {
    const scope = createCancellationScope({ parent, signal: external.signal })
    if (index % 2 === 0) scope.dispose()
    else scope.cancel()
  }
  expect(dependents(external.signal)).toBeLessThanOrEqual(1)
  expect(dependents(parent.signal)).toBe(0)
})

it('releases deadline timers and external subscriptions on expiry', () => {
  const clock = createVirtualClock()
  const external = new AbortController()
  const parent = createCancellationScope()
  for (let index = 0; index < 1_000; index += 1) {
    createCancellationScope({
      parent,
      signal: external.signal,
      deadline: Deadline.after(Duration.seconds(5), clock),
      time: clock,
    })
  }
  expect(clock.pendingTimerCount).toBe(1_000)
  clock.advanceBy(Duration.seconds(5))
  expect(clock.pendingTimerCount).toBe(0)
  expect(dependents(external.signal)).toBeLessThanOrEqual(1)
  expect(dependents(parent.signal)).toBe(0)
})

it('releases deadline timers and scopes disposed while their clock throws', async () => {
  const clock = createVirtualClock()
  let failing = false
  const time: TimeSource = {
    wallNow: () => clock.wallNow(),
    monotonicNow: () => {
      if (failing) throw new Error('clock failed')
      return clock.monotonicNow()
    },
    schedule: (delay, callback) => clock.schedule(delay, callback),
    sleep: (delay, signal) => clock.sleep(delay, signal),
  }
  const external = new AbortController()
  const parent = createCancellationScope({
    deadline: Deadline.after(Duration.seconds(10), time),
    time,
  })
  const references = Array.from({ length: 500 }, () => {
    const scope = createCancellationScope({
      parent,
      signal: external.signal,
      deadline: Deadline.after(Duration.seconds(5), time),
      time,
    })
    failing = true
    scope.dispose()
    failing = false
    scope.dispose()
    return new WeakRef(scope)
  })
  expect(clock.pendingTimerCount).toBe(1)
  // A WeakRef keeps its target alive until the current job ends.
  await new Promise((resolve) => {
    setImmediate(resolve)
  })
  collectGarbage()
  const retained = references.filter((reference) => reference.deref() !== undefined).length
  expect(retained).toBeLessThanOrEqual(2)
  expect([parent.signal.aborted, external.signal.aborted]).toEqual([false, false])
  parent.dispose()
  expect(clock.pendingTimerCount).toBe(0)
})

it.each([
  ['cancelled', Duration.seconds(5)],
  ['expired from the start', Duration.zero],
])('releases scopes that are %s while their parent and signal live on', async (_name, budget) => {
  const time = createVirtualClock()
  const external = new AbortController()
  const parent = createCancellationScope({ time })
  const references = Array.from({ length: 500 }, () => {
    const deadline = Deadline.after(budget, time)
    const scope = createCancellationScope({ parent, signal: external.signal, deadline })
    scope.cancel()
    expect(scope.signal.aborted).toBe(true)
    return new WeakRef(scope)
  })
  // A WeakRef keeps its target alive until the current job ends.
  await new Promise((resolve) => {
    setImmediate(resolve)
  })
  collectGarbage()
  const retained = references.filter((reference) => reference.deref() !== undefined).length
  expect(retained).toBeLessThanOrEqual(2)
  expect([parent.signal.aborted, external.signal.aborted]).toEqual([false, false])
})
