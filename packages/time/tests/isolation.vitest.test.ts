import { afterEach, describe, expect, it, vi } from 'vitest'
import { Duration, type TimeSource } from '../src/index.js'
import { createVirtualClock, type VirtualClock } from '../src/testing.js'

describe('isolation', () => {
  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it('never reads host time or starts host timers', async () => {
    const forbidden = vi.fn(() => {
      throw new Error('Unexpected host time access')
    })
    vi.spyOn(Date, 'now').mockImplementation(forbidden)
    vi.stubGlobal('performance', { now: forbidden })
    for (const name of ['setTimeout', 'setInterval', 'setImmediate', 'queueMicrotask']) {
      vi.stubGlobal(name, forbidden)
    }
    const source: TimeSource = createVirtualClock()
    const clock = source as VirtualClock
    const controller = new AbortController()
    const completed = source.sleep(Duration.seconds(1), controller.signal)
    const cancelled = source.sleep(Duration.seconds(9), controller.signal)
    await clock.advanceByAsync(Duration.seconds(2))
    await completed
    controller.abort('stop')
    await expect(cancelled).rejects.toBe('stop')
    clock.runAll()
    expect(clock.pendingTimerCount).toBe(0)
    expect(forbidden).not.toHaveBeenCalled()
  })
})
