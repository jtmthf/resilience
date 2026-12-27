import { describe, expect, it } from '@fixture/test-runner'
import { Deadline, Duration } from '../src/index.js'
import { systemClock } from '../src/system.js'
import { createVirtualClock } from '../src/testing.js'

describe('Deadline', () => {
  it('tracks remaining time against a virtual clock without allocating timers', () => {
    const clock = createVirtualClock()
    const deadline = Deadline.after(Duration.seconds(5), clock)

    expect(deadline.isUnlimited).toBe(false)
    expect(deadline.remaining()?.equals(Duration.seconds(5))).toBe(true)
    expect(clock.pendingTimerCount).toBe(0)

    clock.advanceBy(Duration.seconds(2))
    expect(deadline.remaining()?.equals(Duration.seconds(3))).toBe(true)
    expect(clock.pendingTimerCount).toBe(0)

    clock.advanceBy(Duration.seconds(3))
    expect(deadline.remaining()?.equals(Duration.zero)).toBe(true)
    expect(clock.pendingTimerCount).toBe(0)

    clock.advanceBy(Duration.seconds(10))
    expect(deadline.remaining()?.equals(Duration.zero)).toBe(true)
    expect(clock.pendingTimerCount).toBe(0)
  })

  it('distinguishes an unlimited deadline from an expired finite one', () => {
    const clock = createVirtualClock()

    expect(Deadline.never.isUnlimited).toBe(true)
    expect(Deadline.never.remaining()).toBeUndefined()

    const expired = Deadline.after(Duration.zero, clock)
    expect(expired.isUnlimited).toBe(false)
    expect(expired.remaining()?.equals(Duration.zero)).toBe(true)
    expect(clock.pendingTimerCount).toBe(0)

    clock.advanceBy(Duration.seconds(60))
    expect(Deadline.never.isUnlimited).toBe(true)
    expect(Deadline.never.remaining()).toBeUndefined()
    expect(expired.remaining()?.equals(Duration.zero)).toBe(true)
    expect(clock.pendingTimerCount).toBe(0)
  })

  it('measures a budget from an earlier instant without renewing it', () => {
    const clock = createVirtualClock()
    const start = clock.monotonicNow()
    const create = () => Deadline.from({ start, budget: Duration.seconds(5), clock })
    clock.advanceBy(Duration.seconds(2))
    const deadline = create()
    expect(deadline.remaining()?.equals(Duration.seconds(3))).toBe(true)

    clock.advanceBy(Duration.seconds(2))
    for (const same of [deadline, create()]) {
      expect(same.remaining()?.equals(Duration.seconds(1))).toBe(true)
    }

    clock.advanceBy(Duration.seconds(2))
    expect(create().remaining()?.equals(Duration.zero)).toBe(true)
  })

  it('rejects a starting instant from an independent clock', () => {
    const start = createVirtualClock().monotonicNow()
    const clock = createVirtualClock()
    expect(() => Deadline.from({ start, budget: Duration.seconds(1), clock })).toThrow(RangeError)
  })

  it('reports whether a deadline shares a clock monotonic timeline', () => {
    const first = createVirtualClock()
    const second = createVirtualClock()
    const finite = Deadline.after(Duration.seconds(1), first)

    expect(finite.isAnchoredTo(first)).toBe(true)
    expect(finite.isAnchoredTo(second)).toBe(false)
    expect(Deadline.never.isAnchoredTo(first)).toBe(true)
    expect(Deadline.never.isAnchoredTo(second)).toBe(true)
  })

  it('rejects constraining finite deadlines from independent clocks', () => {
    const first = createVirtualClock()
    const second = createVirtualClock()
    const parent = Deadline.after(Duration.seconds(5), first)
    const child = Deadline.after(Duration.seconds(3), second)

    expect(() => parent.constrain(child)).toThrow(RangeError)
    expect(() => child.constrain(parent)).toThrow(RangeError)
    expect(first.pendingTimerCount).toBe(0)
    expect(second.pendingTimerCount).toBe(0)
  })
})

describe('hasExpired', () => {
  it('becomes true once the clock reaches the target', () => {
    const clock = createVirtualClock()
    const deadline = Deadline.after(Duration.seconds(1), clock)
    clock.advanceBy(Duration.nanoseconds(999_999_999))
    expect(deadline.hasExpired).toBe(false)
    clock.advanceBy(Duration.nanoseconds(1))
    expect(deadline.hasExpired).toBe(true)
    expect(Deadline.never.hasExpired).toBe(false)
  })

  it('follows the system clock, but not after a method of a copy was replaced', () => {
    const start = systemClock.monotonicNow()
    expect(Deadline.after(Duration.zero, systemClock).hasExpired).toBe(true)
    expect(Deadline.after(Duration.seconds(60), systemClock).hasExpired).toBe(false)
    let now = start
    const clock = { ...systemClock, monotonicNow: () => now }
    const deadline = Deadline.after(Duration.seconds(60), clock)
    expect(deadline.hasExpired).toBe(false)
    now = start.add(Duration.seconds(60))
    expect(deadline.hasExpired).toBe(true)
  })
})

it('stays exact beyond the largest safe integer of nanoseconds', () => {
  const clock = createVirtualClock()
  const limit = Duration.nanoseconds(BigInt(Number.MAX_SAFE_INTEGER))
  const start = clock.monotonicNow()
  const later = start.add(limit).add(Duration.nanoseconds(2))
  expect(later.nanoseconds - start.nanoseconds).toBe(9_007_199_254_740_993n)
  expect(start.add(limit).until(later).nanoseconds).toBe(2n)
  expect(later.subtract(Duration.nanoseconds(2)).equals(start.add(limit))).toBe(true)
  expect(limit.add(Duration.nanoseconds(1)).equals(Duration.nanoseconds(2n ** 53n))).toBe(true)
  expect(Duration.compare(limit, limit.add(Duration.nanoseconds(1)))).toBe(-1)
})
