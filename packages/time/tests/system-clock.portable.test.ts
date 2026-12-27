import { describe, expect, it } from '@fixture/test-runner'
import { Duration, WallClockInstant, type Clock } from '../src/index.js'
import { systemInstant, systemMonotonicNanoseconds } from '../src/internal.js'
import { systemClock, systemSleeper, systemTimeSource } from '../src/system.js'

describe('systemClock', () => {
  it('implements the structural Clock contract on the shared system timeline', () => {
    const clock: Clock = systemClock
    const first = clock.monotonicNow()
    const second = clock.monotonicNow()
    expect(first.nanoseconds).toBeGreaterThanOrEqual(0n)
    expect(second.nanoseconds).toBeGreaterThanOrEqual(first.nanoseconds)
    expect(second.since(first).nanoseconds).toBe(second.nanoseconds - first.nanoseconds)
  })

  it('shares its timeline with readings kept as numbers', () => {
    const before = systemClock.monotonicNow()
    const reading = systemMonotonicNanoseconds()
    const after = systemClock.monotonicNow()
    expect(Number.isInteger(reading)).toBe(true)
    const instant = systemInstant(reading)
    expect(instant.nanoseconds).toBe(BigInt(reading))
    expect(instant.since(before).nanoseconds).toBeGreaterThanOrEqual(0n)
    expect(after.since(instant).nanoseconds).toBeGreaterThanOrEqual(0n)
  })

  it('keeps a reading exact beyond the safe integers', () => {
    expect(systemInstant(2 ** 60).nanoseconds).toBe(2n ** 60n)
  })

  it('reads the host wall clock as exact epoch nanoseconds', () => {
    const wall = systemClock.wallNow()
    expect(wall).toBeInstanceOf(WallClockInstant)
    const expectedMilliseconds = BigInt(Date.now())
    const actualMilliseconds = wall.epochNanoseconds / 1_000_000n
    const difference = actualMilliseconds - expectedMilliseconds
    expect(difference >= -1_000n && difference <= 1_000n).toBe(true)
  })

  it('measures a real host delay with the monotonic timeline', async () => {
    const host = globalThis as unknown as {
      setTimeout(callback: () => void, delayMilliseconds: number): unknown
    }
    const before = systemClock.monotonicNow()
    await new Promise<void>((resolve) => {
      host.setTimeout(resolve, 10)
    })
    const after = systemClock.monotonicNow()
    const elapsed = after.since(before)
    expect(elapsed.nanoseconds).toBe(after.nanoseconds - before.nanoseconds)
    expect(elapsed.nanoseconds).toBeGreaterThan(0n)
  })
})

it('delivers a system timer no earlier than its target on the shared timeline', async () => {
  const delay = Duration.milliseconds(5)
  const before = systemClock.monotonicNow()
  await new Promise<void>((resolve) => {
    systemTimeSource.schedule(delay, resolve)
  })
  expect(systemTimeSource.monotonicNow().since(before).nanoseconds).toBeGreaterThanOrEqual(
    delay.nanoseconds,
  )
})

it('lets previously queued host timers run before a zero sleep completes', async () => {
  let ran = false
  setTimeout(() => {
    ran = true
  }, 0)
  await systemSleeper.sleep(Duration.nanoseconds(0))
  expect(ran).toBe(true)
})

it('preserves a falsy abort reason even when an earlier listener stops propagation', async () => {
  const controller = new AbortController()
  controller.signal.addEventListener('abort', (event) => event.stopImmediatePropagation())
  const pending = systemSleeper.sleep(Duration.zero, controller.signal)
  controller.abort(false)
  await expect(pending).rejects.toBe(false)
})
