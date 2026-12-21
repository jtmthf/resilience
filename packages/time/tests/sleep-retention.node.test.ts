import { expect, it, vi, afterEach } from 'vitest'
import { Duration } from '../src/index.js'
import { systemTimeSource } from '../src/system.js'

afterEach(() => {
  vi.useRealTimers()
})

it('leaves nothing per finished sleep on a live signal', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  // Node.js records any() dependents here and drops them only after garbage collection.
  const dependents = (signal: AbortSignal) => {
    const symbol = Object.getOwnPropertySymbols(signal).find(
      ({ description }) => description === 'kDependantSignals',
    )
    if (symbol === undefined) return 0
    return (signal as unknown as Record<symbol, Set<unknown> | undefined>)[symbol]?.size ?? 0
  }
  const control = new AbortController()
  const composed = [AbortSignal.any([control.signal]), AbortSignal.any([control.signal])]
  expect(dependents(control.signal)).toBe(composed.length)

  const { signal } = new AbortController()
  for (let index = 0; index < 100; index += 1) {
    const pending = systemTimeSource.sleep(Duration.zero, signal)
    vi.advanceTimersByTime(0)
    await pending
  }
  expect(dependents(signal)).toBeLessThanOrEqual(1)
})
