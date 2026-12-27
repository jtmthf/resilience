import { describe, expect, it } from '@fixture/test-runner'
import { Deadline, Duration } from '../src/index.js'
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
