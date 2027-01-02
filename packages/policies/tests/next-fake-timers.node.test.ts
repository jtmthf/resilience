// Test runners can fake the timers of the host without its clock, as that of Node.js does.
import { policy, retry, timeout, TimeoutError } from '@resiliencejs/policies/next'
import { afterEach, expect, it, vi } from 'vitest'

afterEach(() => {
  vi.useRealTimers()
})

it.each([
  ['alone', ['setTimeout', 'clearTimeout'] as const],
  ['with the clock', ['setTimeout', 'clearTimeout', 'performance'] as const],
])('times out under fake timers %s', async (_, toFake) => {
  vi.useFakeTimers({ toFake: [...toFake] })
  const reasons: unknown[] = []
  for (const list of [timeout('1ms'), timeout('1s'), policy(timeout('60d'))]) {
    const result = list.run(() => new Promise<never>(() => {}))
    void result.catch((error: unknown) => reasons.push(error))
  }
  await vi.advanceTimersByTimeAsync(999)
  expect(reasons.length).toBe(1)
  await vi.advanceTimersByTimeAsync(1)
  expect(reasons.length).toBe(2)
  await vi.advanceTimersByTimeAsync(60 * 24 * 60 * 60 * 1_000)
  expect(reasons.length).toBe(3)
  expect(reasons.every((reason) => TimeoutError.is(reason))).toBe(true)
  expect(vi.getTimerCount()).toBe(0)
})

it('waits between tries under fake timers', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  let calls = 0
  const result = retry({ delay: '1s' }).run(() => {
    calls += 1
    if (calls < 3) throw new Error('down')
    return calls
  })
  await vi.advanceTimersByTimeAsync(1_999)
  expect(calls).toBe(2)
  await vi.advanceTimersByTimeAsync(1)
  expect(await result).toBe(3)
  expect(vi.getTimerCount()).toBe(0)
})
