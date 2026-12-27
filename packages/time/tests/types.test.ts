import { describe, expect, expectTypeOf, it } from 'vitest'
import {
  createMonotonicTimeline,
  Deadline,
  Duration,
  MonotonicInstant,
  WallClockInstant,
  type Clock,
  type DurationInput,
  type MonotonicTimeline,
  type RoundingMode,
  type RoundingOptions,
} from '../src/index.js'
import { systemClock } from '../src/system.js'

export function rejectedInstantUsage({
  wall,
  monotonic,
  timeline,
}: {
  wall: WallClockInstant
  monotonic: MonotonicInstant
  timeline: MonotonicTimeline
}): void {
  // @ts-expect-error epoch nanoseconds must be a bigint
  WallClockInstant.fromEpochNanoseconds(0)
  // @ts-expect-error mixed instant types are rejected at compile time
  WallClockInstant.compare(wall, monotonic)
  // @ts-expect-error mixed instant types are rejected at compile time
  MonotonicInstant.compare(wall, monotonic)
  // @ts-expect-error mixed instant types cannot be compared
  wall.equals(monotonic)
  // @ts-expect-error mixed instant types cannot be measured
  monotonic.since(wall)
  // @ts-expect-error mixed instant types cannot be measured
  wall.since(monotonic)
  // @ts-expect-error monotonic instants must be built from a timeline
  timeline.instant(0)
  // @ts-expect-error a raw number is not a Duration
  wall.add(1000)
  // @ts-expect-error a raw number is not a Duration
  monotonic.add(1000)
  // @ts-expect-error instants are created through factories
  new WallClockInstant(0n)
  // @ts-expect-error instants are created through timelines
  new MonotonicInstant(0n)
  // @ts-expect-error wall-clock instants are immutable
  wall.epochNanoseconds = 0n
  // @ts-expect-error monotonic instants are immutable
  monotonic.nanoseconds = 0n
  // @ts-expect-error a clock must provide both readings
  const incompleteClock: Clock = { wallNow: () => wall }
  incompleteClock.wallNow()
}

export function rejectedUsage(duration: Duration): void {
  // @ts-expect-error configuration must include a unit in text
  Duration.parse(1)
  // @ts-expect-error months have no fixed length
  duration.toUnit('month')
  // @ts-expect-error a raw number is not a Duration
  duration.add(1000)
  // @ts-expect-error a raw bigint is not a Duration
  duration.subtract(1000n)
  // @ts-expect-error a raw number is not a Duration
  duration.saturatingSubtract(5)
  // @ts-expect-error a raw number is not a Duration
  duration.equals(0)
  // @ts-expect-error a structural look-alike is not a Duration
  Duration.compare(duration, { nanoseconds: 0n })
  // @ts-expect-error quantities must be numbers or bigints
  Duration.seconds('5')
  // @ts-expect-error factors must be numbers or bigints, not Durations
  duration.multiply(duration)
  // @ts-expect-error unsupported rounding mode
  duration.divide(3, { roundingMode: 'halfUp' })
  // @ts-expect-error Durations are created through unit factories
  new Duration(1n)
  // @ts-expect-error Durations are immutable
  duration.nanoseconds = 1n
}

export function rejectedDeadlineUsage({
  deadline,
  monotonic,
  clock,
}: {
  deadline: Deadline
  monotonic: MonotonicInstant
  clock: Clock
}): void {
  // @ts-expect-error a raw number is not a Duration
  Deadline.after(1000, clock)
  // @ts-expect-error a MonotonicInstant is not a wall-clock target
  Deadline.at(monotonic, clock)
  // @ts-expect-error a budget starts at a monotonic instant, not a wall-clock one
  Deadline.from({ start: clock.wallNow(), budget: Duration.zero, clock })
  // @ts-expect-error a plain object is not a Deadline
  deadline.constrain({})
  // @ts-expect-error deadlines are created through factories
  new Deadline()
  // @ts-expect-error unlimited deadlines are immutable
  Deadline.never = deadline
  // @ts-expect-error deadline expiry state is read-only
  deadline.isUnlimited = true
}

export function temporalUsage(
  temporalDuration: Temporal.Duration,
  temporalInstant: Temporal.Instant,
): [Temporal.Duration, Temporal.Instant] {
  const duration: Duration = Duration.fromTemporal(temporalDuration)
  const instant: WallClockInstant = WallClockInstant.fromTemporal(temporalInstant)
  const durationRoundTrip: Temporal.Duration = duration.toTemporal()
  const instantRoundTrip: Temporal.Instant = instant.toTemporal()
  expectTypeOf<typeof MonotonicInstant>().not.toHaveProperty('fromTemporal')
  expectTypeOf<MonotonicInstant>().not.toHaveProperty('toTemporal')
  // @ts-expect-error a Temporal.Instant is not a Temporal.Duration
  Duration.fromTemporal(temporalInstant)
  // @ts-expect-error a Temporal.Duration is not a Temporal.Instant
  WallClockInstant.fromTemporal(temporalDuration)
  return [durationRoundTrip, instantRoundTrip]
}

describe('Duration type contract', () => {
  it('exposes factories, exact readings and arithmetic over Durations', () => {
    const duration = Duration.milliseconds(1.5)
    expect(duration.nanoseconds).toBe(1_500_000n)
    expectTypeOf<typeof Duration.seconds>().parameter(0).toEqualTypeOf<number | bigint>()
    expectTypeOf<typeof Duration.seconds>().returns.toEqualTypeOf<Duration>()
    expectTypeOf(Duration.parse('1s')).toEqualTypeOf<Duration>()
    expectTypeOf<DurationInput>().toEqualTypeOf<Duration | string>()
    expectTypeOf(duration.toUnit('microsecond')).toEqualTypeOf<bigint>()
    expectTypeOf(duration.nanoseconds).toEqualTypeOf<bigint>()
    expectTypeOf<Duration['add']>().parameter(0).toEqualTypeOf<Duration>()
    expectTypeOf<Duration['multiply']>().parameter(1).toEqualTypeOf<RoundingOptions | undefined>()
    expectTypeOf(Duration.compare).returns.toEqualTypeOf<-1 | 0 | 1>()
    expectTypeOf<RoundingMode>().toEqualTypeOf<'floor' | 'ceil' | 'trunc' | 'halfEven'>()
  })
})

describe('Deadline type contract', () => {
  it('tracks remaining time against a monotonic-only structural clock', () => {
    let now = createMonotonicTimeline().instant(0n)
    const clock = { monotonicNow: () => now }
    const deadline = Deadline.after(Duration.seconds(5), clock)

    expect(deadline.isUnlimited).toBe(false)
    expect(deadline.remaining()?.equals(Duration.seconds(5))).toBe(true)

    now = now.add(Duration.seconds(2))
    expect(deadline.remaining()?.equals(Duration.seconds(3))).toBe(true)

    expectTypeOf<typeof Deadline.after>().returns.toEqualTypeOf<Deadline>()
    expectTypeOf<typeof Deadline.at>().returns.toEqualTypeOf<Deadline>()
    expectTypeOf(deadline.constrain(deadline)).toEqualTypeOf<Deadline>()
    expectTypeOf(deadline.remaining()).toEqualTypeOf<Duration | undefined>()
    expectTypeOf(deadline.isUnlimited).toEqualTypeOf<boolean>()
    expectTypeOf(deadline.isAnchoredTo(clock)).toEqualTypeOf<boolean>()
  })
})

describe('Instant and Clock type contract', () => {
  it('exposes separate instant types, timelines and the structural Clock contract', () => {
    const timeline = createMonotonicTimeline()
    const monotonic = timeline.instant(0n)
    const wall = WallClockInstant.fromEpochNanoseconds(0n)
    expectTypeOf(createMonotonicTimeline).returns.toEqualTypeOf<MonotonicTimeline>()
    expectTypeOf(timeline).toEqualTypeOf<MonotonicTimeline>()
    expectTypeOf(monotonic).toEqualTypeOf<MonotonicInstant>()
    expectTypeOf(wall).toEqualTypeOf<WallClockInstant>()
    expectTypeOf(wall.epochNanoseconds).toEqualTypeOf<bigint>()
    expectTypeOf(monotonic.nanoseconds).toEqualTypeOf<bigint>()
    expectTypeOf(wall.since(wall)).toEqualTypeOf<Duration>()
    expectTypeOf(monotonic.since(monotonic)).toEqualTypeOf<Duration>()
    expectTypeOf(WallClockInstant.compare).returns.toEqualTypeOf<-1 | 0 | 1>()
    expectTypeOf(MonotonicInstant.compare).returns.toEqualTypeOf<-1 | 0 | 1>()
    expectTypeOf<Clock['wallNow']>().returns.toEqualTypeOf<WallClockInstant>()
    expectTypeOf<Clock['monotonicNow']>().returns.toEqualTypeOf<MonotonicInstant>()
    expectTypeOf(systemClock).toEqualTypeOf<Clock>()
  })
})

describe('Temporal type contract', () => {
  it('exposes native Temporal conversions on Duration and wall-clock instants', () => {
    expectTypeOf(Duration.fromTemporal).returns.toEqualTypeOf<Duration>()
    expectTypeOf(WallClockInstant.fromTemporal).returns.toEqualTypeOf<WallClockInstant>()
    expectTypeOf<Duration['toTemporal']>().returns.toEqualTypeOf<Temporal.Duration>()
    expectTypeOf<WallClockInstant['toTemporal']>().returns.toEqualTypeOf<Temporal.Instant>()
  })
})

export function narrowedTemporalValues(value: unknown): void {
  if (value instanceof Duration) {
    Duration.zero.add(value)
    expectTypeOf(value.toTemporal()).toEqualTypeOf<Temporal.Duration>()
  }
  if (value instanceof WallClockInstant) {
    WallClockInstant.compare(value, value)
    expectTypeOf(value.toTemporal()).toEqualTypeOf<Temporal.Instant>()
  }
}
