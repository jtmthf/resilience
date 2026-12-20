import { describe, expect, it } from 'vitest'
import { WallClockInstant, type Clock } from '../src/index.js'
import { systemClock } from '../src/system.js'

describe('systemClock', () => {
  it('implements the structural Clock contract on the shared system timeline', () => {
    const clock: Clock = systemClock
    const first = clock.monotonicNow()
    const second = clock.monotonicNow()
    expect(first.nanoseconds).toBeGreaterThanOrEqual(0n)
    expect(second.nanoseconds).toBeGreaterThanOrEqual(first.nanoseconds)
    expect(second.since(first).nanoseconds).toBe(second.nanoseconds - first.nanoseconds)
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
