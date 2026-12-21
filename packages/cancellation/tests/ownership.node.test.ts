import { expect, it } from 'vitest'
import { Deadline, Duration } from '@resilience/time'
import { createVirtualClock } from '@resilience/time/testing'
import { createCancellationScope } from '../src/index.js'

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
