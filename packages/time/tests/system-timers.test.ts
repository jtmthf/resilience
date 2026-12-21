import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { Duration, type Timer } from '../src/index.js'
import { systemTimer, systemTimeSource } from '../src/system.js'

let now = 0

beforeEach(() => {
  now = 0
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  vi.stubGlobal('performance', { now: () => now })
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

it('rounds up to milliseconds and rechecks the monotonic target on early delivery', () => {
  const host = vi.spyOn(globalThis, 'setTimeout')
  const timer: Timer = systemTimer
  const callback = vi.fn()
  const handle = timer.schedule(Duration.nanoseconds(1_500_000), callback)
  expect(host).toHaveBeenLastCalledWith(expect.any(Function), 2)
  now = 1
  vi.advanceTimersByTime(1)
  expect(callback).not.toHaveBeenCalled()
  now = 1.25
  vi.advanceTimersByTime(1)
  expect(callback).not.toHaveBeenCalled()
  now = 1.5
  vi.advanceTimersByTime(1)
  expect(callback).toHaveBeenCalledOnce()
  handle.cancel()
  expect(vi.getTimerCount()).toBe(0)
})

it('splits long waits and cancels the pending segment idempotently', () => {
  const host = vi.spyOn(globalThis, 'setTimeout')
  const callback = vi.fn()
  const handle = systemTimer.schedule(Duration.milliseconds(2_147_483_650n), callback)
  expect(host).toHaveBeenLastCalledWith(expect.any(Function), 2_147_483_647)
  now = 2_147_483_647
  vi.advanceTimersToNextTimer()
  expect(host).toHaveBeenLastCalledWith(expect.any(Function), 3)
  handle.cancel()
  handle.cancel()
  expect(vi.getTimerCount()).toBe(0)
  now += 3
  vi.advanceTimersByTime(3)
  expect(callback).not.toHaveBeenCalled()
})

it('rejects pre-aborted sleep before subscribing or acquiring a timer', async () => {
  const signal = AbortSignal.abort({ stopped: true })
  const subscribe = vi.spyOn(signal, 'addEventListener')
  const schedule = vi.spyOn(globalThis, 'setTimeout')
  await expect(systemTimeSource.sleep(Duration.seconds(1), signal)).rejects.toBe(signal.reason)
  expect(subscribe).not.toHaveBeenCalled()
  expect(schedule).not.toHaveBeenCalled()
})

it('cancels the losing timer and preserves a falsy abort reason', async () => {
  const controller = new AbortController()
  const pending = systemTimeSource.sleep(Duration.seconds(2), controller.signal)
  expect(vi.getTimerCount()).toBe(1)
  controller.abort(false)
  expect(vi.getTimerCount()).toBe(0)
  await expect(pending).rejects.toBe(false)
})

it('yields zero sleep to a timer turn and detaches the losing listener immediately', async () => {
  const controller = new AbortController()
  const remove = vi.spyOn(AbortSignal.prototype, 'removeEventListener')
  const done = vi.fn()
  const pending = systemTimeSource.sleep(Duration.seconds(0), controller.signal).then(done)
  await Promise.resolve()
  expect(done).not.toHaveBeenCalled()
  vi.advanceTimersByTime(0)
  expect(remove).toHaveBeenCalledWith('abort', expect.any(Function))
  controller.abort()
  await pending
  expect(done).toHaveBeenCalledOnce()
})

it('releases the timer if listener registration fails', async () => {
  const { signal } = new AbortController()
  const failure = new Error('subscription failed')
  vi.spyOn(AbortSignal.prototype, 'addEventListener').mockImplementation(() => {
    throw failure
  })
  await expect(systemTimeSource.sleep(Duration.seconds(1), signal)).rejects.toBe(failure)
  expect(vi.getTimerCount()).toBe(0)
})

it('rejects and detaches the listener if a later timer segment cannot start', async () => {
  const { signal } = new AbortController()
  const remove = vi.spyOn(AbortSignal.prototype, 'removeEventListener')
  const pending = systemTimeSource.sleep(Duration.seconds(1), signal)
  const failure = new Error('timer unavailable')
  vi.spyOn(globalThis, 'setTimeout').mockImplementation(() => {
    throw failure
  })
  vi.advanceTimersToNextTimer()
  await expect(pending).rejects.toBe(failure)
  expect(remove).toHaveBeenCalledWith('abort', expect.any(Function))
  expect(vi.getTimerCount()).toBe(0)
})

it('still cancels when another listener stops abort event propagation', async () => {
  const controller = new AbortController()
  controller.signal.addEventListener('abort', (event) => event.stopImmediatePropagation())
  const pending = systemTimeSource.sleep(Duration.seconds(1), controller.signal)
  controller.abort()
  expect(vi.getTimerCount()).toBe(0)
  await expect(pending).rejects.toBe(controller.signal.reason)
})

it('leaves nothing per finished sleep on a live signal', async () => {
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

it('cancels only the sleeps still pending on a shared signal', async () => {
  const controller = new AbortController()
  const finished = systemTimeSource.sleep(Duration.zero, controller.signal)
  const pending = [1, 2].map((seconds) =>
    systemTimeSource.sleep(Duration.seconds(seconds), controller.signal),
  )
  vi.advanceTimersByTime(0)
  await finished
  controller.abort('stop')
  expect(vi.getTimerCount()).toBe(0)
  await expect(Promise.allSettled(pending)).resolves.toEqual([
    { status: 'rejected', reason: 'stop' },
    { status: 'rejected', reason: 'stop' },
  ])
})
