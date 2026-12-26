import { describe, expect, it, vi } from 'vitest'
import { createCompatDuration, monotonicNow, schedule, sleep } from '../src/compat.js'

describe('compatibility probe', () => {
  it('reads monotonic time and schedules cancellable timers', async () => {
    const before = monotonicNow()
    const events: string[] = []
    schedule(0, () => events.push('zero'))
    const cancel = schedule(0, () => events.push('cancelled'))
    cancel()
    cancel()
    schedule(5, () => events.push('five'))
    await sleep(15)

    expect(events).toEqual(['zero', 'five'])
    expect(monotonicNow()).toBeGreaterThanOrEqual(before)
  })

  it('settles sleeps once and handles cancellation before starting', async () => {
    const controller = new AbortController()
    const pending = sleep(50, controller.signal)
    controller.abort('stop')
    await expect(pending).resolves.toBe('cancelled')

    const preAborted = new AbortController()
    preAborted.abort('already')
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout')
    await expect(sleep(50, preAborted.signal)).resolves.toBe('cancelled')
    expect(setTimeoutSpy).not.toHaveBeenCalled()
    setTimeoutSpy.mockRestore()

    await expect(sleep(0)).resolves.toBe('completed')
  })

  it('performs ordinary Duration arithmetic without Temporal', () => {
    expect(createCompatDuration(4n).add(createCompatDuration(6n)).nanoseconds).toBe(10n)
  })
})
