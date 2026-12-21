import { describe, expect, it } from '@fixture/test-runner'
import {
  createMonotonicTimeline,
  Duration,
  MonotonicInstant,
  WallClockInstant,
  type Clock,
} from '../src/index.js'

describe('WallClockInstant', () => {
  it('represents exact signed nanoseconds on the external timeline', () => {
    expect(WallClockInstant.fromEpochNanoseconds(0n).epochNanoseconds).toBe(0n)
    expect(WallClockInstant.fromEpochNanoseconds(-1n).epochNanoseconds).toBe(-1n)
    expect(WallClockInstant.fromEpochNanoseconds(1_700_000_000_000_000_000n).epochNanoseconds).toBe(
      1_700_000_000_000_000_000n,
    )
  })

  it('adds and subtracts Durations immutably', () => {
    const start = WallClockInstant.fromEpochNanoseconds(5_000_000_000n)
    const later = start.add(Duration.seconds(2))
    const earlier = start.subtract(Duration.seconds(2))
    expect(later.epochNanoseconds).toBe(7_000_000_000n)
    expect(earlier.epochNanoseconds).toBe(3_000_000_000n)
    expect(start.epochNanoseconds).toBe(5_000_000_000n)
  })

  it('measures and compares wall-clock instants', () => {
    const start = WallClockInstant.fromEpochNanoseconds(1_000n)
    const end = start.add(Duration.nanoseconds(500))
    expect(end.since(start).nanoseconds).toBe(500n)
    expect(start.until(end).nanoseconds).toBe(500n)
    expect(end.equals(start)).toBe(false)
    expect(end.equals(WallClockInstant.fromEpochNanoseconds(1_500n))).toBe(true)
    expect(WallClockInstant.compare(start, end)).toBe(-1)
    expect(WallClockInstant.compare(end, start)).toBe(1)
    expect(WallClockInstant.compare(start, WallClockInstant.fromEpochNanoseconds(1_000n))).toBe(0)
    expect(
      [end, start].sort(WallClockInstant.compare).map((instant) => instant.epochNanoseconds),
    ).toEqual([1_000n, 1_500n])
  })

  it('rejects negative differences with a RangeError', () => {
    const start = WallClockInstant.fromEpochNanoseconds(1_000n)
    const end = start.add(Duration.nanoseconds(500))
    expect(() => start.since(end)).toThrow(RangeError)
    expect(() => end.until(start)).toThrow(RangeError)
  })

  it('rejects invalid factory values and foreign look-alikes', () => {
    expect(() => WallClockInstant.fromEpochNanoseconds(0 as never)).toThrow(TypeError)
    expect(() => WallClockInstant.fromEpochNanoseconds('0' as never)).toThrow(TypeError)
    expect(() =>
      WallClockInstant.fromEpochNanoseconds(0n).equals({ epochNanoseconds: 0n } as never),
    ).toThrow(TypeError)
    expect(() =>
      WallClockInstant.compare(
        { epochNanoseconds: 0n } as never,
        WallClockInstant.fromEpochNanoseconds(0n),
      ),
    ).toThrow(TypeError)
    expect(() => WallClockInstant.fromEpochNanoseconds(0n).add(1 as never)).toThrow(TypeError)
  })

  it('prevents direct construction, mutation and implicit numeric coercion', () => {
    const WallClockInstantConstructor = WallClockInstant as unknown as new (
      value: bigint,
    ) => WallClockInstant
    expect(() => new WallClockInstantConstructor(0n)).toThrow(TypeError)
    const instant = WallClockInstant.fromEpochNanoseconds(1n)
    expect(Object.isFrozen(instant)).toBe(true)
    expect(() => {
      ;(instant as { epochNanoseconds: bigint }).epochNanoseconds = 2n
    }).toThrow(TypeError)
    expect(() => +instant).toThrow(TypeError)
    expect(() => instant.valueOf()).toThrow(TypeError)
  })
})

describe('MonotonicInstant', () => {
  it('represents exact non-negative nanoseconds on one timeline', () => {
    const timeline = createMonotonicTimeline()
    const instant = timeline.instant(1_000n)
    expect(instant.nanoseconds).toBe(1_000n)
    expect(instant.add(Duration.nanoseconds(500)).nanoseconds).toBe(1_500n)
    expect(instant.subtract(Duration.nanoseconds(400)).nanoseconds).toBe(600n)
    expect(instant.nanoseconds).toBe(1_000n)
  })

  it('measures and compares instants on the same timeline', () => {
    const timeline = createMonotonicTimeline()
    const start = timeline.instant(1_000n)
    const end = timeline.instant(1_500n)
    expect(end.since(start).nanoseconds).toBe(500n)
    expect(start.until(end).nanoseconds).toBe(500n)
    expect(end.equals(timeline.instant(1_500n))).toBe(true)
    expect(MonotonicInstant.compare(start, end)).toBe(-1)
    expect(MonotonicInstant.compare(end, start)).toBe(1)
    expect(MonotonicInstant.compare(start, timeline.instant(1_000n))).toBe(0)
  })

  it('rejects negative instants, underflow and invalid values', () => {
    const timeline = createMonotonicTimeline()
    expect(() => timeline.instant(-1n)).toThrow(RangeError)
    expect(() => timeline.instant(0 as never)).toThrow(TypeError)
    expect(() => timeline.instant(0n).subtract(Duration.nanoseconds(1))).toThrow(RangeError)
    expect(() => timeline.instant(1_000n).since(timeline.instant(1_500n))).toThrow(RangeError)
    expect(() => timeline.instant(0n).equals({ nanoseconds: 0n } as never)).toThrow(TypeError)
  })

  it('rejects comparisons and differences across monotonic timelines synchronously', () => {
    const first = createMonotonicTimeline()
    const second = createMonotonicTimeline()
    const left = first.instant(1_000n)
    const right = second.instant(1_000n)
    expect(() => MonotonicInstant.compare(left, right)).toThrow(RangeError)
    expect(() => left.since(right)).toThrow(RangeError)
    expect(() => right.since(left)).toThrow(RangeError)
    expect(() => left.until(right)).toThrow(RangeError)
    expect(() => left.equals(right)).toThrow(RangeError)
  })

  it('rejects mixed instant types synchronously when forced past types', () => {
    const timeline = createMonotonicTimeline()
    const monotonic = timeline.instant(1_000n)
    const wall = WallClockInstant.fromEpochNanoseconds(1_000n)
    expect(() => MonotonicInstant.compare(wall as never, monotonic)).toThrow(TypeError)
    expect(() => monotonic.since(wall as never)).toThrow(TypeError)
    expect(() => monotonic.equals(wall as never)).toThrow(TypeError)
    expect(() => WallClockInstant.compare(wall, monotonic as never)).toThrow(TypeError)
    expect(() => wall.since(monotonic as never)).toThrow(TypeError)
  })

  it('prevents direct construction, mutation and implicit numeric coercion', () => {
    const MonotonicInstantConstructor = (
      createMonotonicTimeline().instant(0n) as unknown as {
        constructor: new (value: bigint) => MonotonicInstant
      }
    ).constructor
    expect(() => new MonotonicInstantConstructor(0n)).toThrow(TypeError)
    const instant = createMonotonicTimeline().instant(1n)
    expect(Object.isFrozen(instant)).toBe(true)
    expect(() => {
      ;(instant as { nanoseconds: bigint }).nanoseconds = 2n
    }).toThrow(TypeError)
    expect(() => +instant).toThrow(TypeError)
    expect(() => instant.valueOf()).toThrow(TypeError)
  })
})

describe('Clock contract', () => {
  it('accepts a structural controlled clock and preserves elapsed measurements across a backward wall correction', () => {
    const timeline = createMonotonicTimeline()
    let wallNanoseconds = 10_000_000_000n
    let monotonicNanoseconds = 0n
    const clock: Clock = {
      wallNow: () => WallClockInstant.fromEpochNanoseconds(wallNanoseconds),
      monotonicNow: () => timeline.instant(monotonicNanoseconds),
    }

    const wallStart = clock.wallNow()
    const monotonicStart = clock.monotonicNow()

    // The wall clock is corrected backwards by two seconds while the
    // monotonic timeline advances by five seconds.
    wallNanoseconds -= 2_000_000_000n
    monotonicNanoseconds += 5_000_000_000n

    const wallEnd = clock.wallNow()
    const monotonicEnd = clock.monotonicNow()

    expect(WallClockInstant.compare(wallEnd, wallStart)).toBe(-1)
    expect(() => wallEnd.since(wallStart)).toThrow(RangeError)
    expect(monotonicEnd.since(monotonicStart).equals(Duration.seconds(5))).toBe(true)
    expect(monotonicEnd.since(monotonicStart).nanoseconds).toBe(5_000_000_000n)
  })
})
