import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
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

describe('sleeps that start together', () => {
  const sleep = (milliseconds: number) =>
    systemTimeSource.sleep(Duration.nanoseconds(milliseconds * 1_000_000))

  it('share one timer, and each ends only once its own time has passed', async () => {
    const ended: string[] = []
    const first = sleep(1).then(() => ended.push('first'))
    now = 0.75
    const second = sleep(1).then(() => ended.push('second'))
    expect(vi.getTimerCount()).toBe(1)
    now = 1.25
    vi.advanceTimersByTime(1)
    await first
    expect(ended).toEqual(['first'])
    expect(vi.getTimerCount()).toBe(1)
    now = 2.25
    vi.advanceTimersByTime(1)
    await second
    expect(ended).toEqual(['first', 'second'])
    expect(vi.getTimerCount()).toBe(0)
  })

  it('use separate timers for different delays or later turns', async () => {
    const waits = [sleep(1), sleep(2)]
    expect(vi.getTimerCount()).toBe(2)
    await Promise.resolve()
    waits.push(sleep(2))
    expect(vi.getTimerCount()).toBe(3)
    now = 2
    vi.advanceTimersByTime(2)
    await Promise.all(waits)
  })

  it('never join a timer that has already fired', async () => {
    const first = sleep(1)
    now = 1
    vi.advanceTimersByTime(1)
    const second = sleep(1)
    now = 2
    vi.advanceTimersByTime(1)
    await Promise.all([first, second])
    expect(vi.getTimerCount()).toBe(0)
  })

  it('all reject if the clock or a later timer fails', async () => {
    const waits = [sleep(1), sleep(1)]
    vi.stubGlobal('performance', undefined)
    vi.advanceTimersByTime(1)
    const results = await Promise.allSettled(waits)
    expect(results.map(({ status }) => status)).toEqual(['rejected', 'rejected'])
    await expect(sleep(1)).rejects.toThrow('performance.now()')
  })
})
