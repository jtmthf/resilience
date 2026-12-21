import { assert, bigInt, integer, property } from 'fast-check'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  createMonotonicTimeline,
  Duration,
  MonotonicInstant,
  WallClockInstant,
} from '../src/index.js'

const temporalAvailable = typeof Temporal !== 'undefined'
const TEMPORAL_DURATION_LIMIT_NANOSECONDS = 2n ** 53n * 1_000_000_000n
const TEMPORAL_INSTANT_LIMIT_NANOSECONDS = 8_640_000_000_000_000_000_000n

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('Temporal availability', () => {
  it('checks availability on use and keeps values usable when Temporal is absent', () => {
    vi.stubGlobal('Temporal', undefined)

    expect(() => Duration.fromTemporal({} as never)).toThrow(/Temporal is not available/)
    expect(() => Duration.seconds(1).toTemporal()).toThrow(/Temporal is not available/)
    expect(() => WallClockInstant.fromTemporal({} as never)).toThrow(/Temporal is not available/)
    expect(() => WallClockInstant.fromEpochNanoseconds(0n).toTemporal()).toThrow(
      /Temporal is not available/,
    )

    expect(Duration.seconds(1).add(Duration.seconds(2)).nanoseconds).toBe(3_000_000_000n)
    expect(
      WallClockInstant.fromEpochNanoseconds(1_000n).add(Duration.nanoseconds(500)).epochNanoseconds,
    ).toBe(1_500n)
  })

  it('does not expose Temporal conversion on monotonic instants', () => {
    expect('fromTemporal' in MonotonicInstant).toBe(false)
    const monotonic = createMonotonicTimeline().instant(0n)
    expect('toTemporal' in monotonic).toBe(false)
    expect(
      (MonotonicInstant as unknown as { readonly fromTemporal?: unknown }).fromTemporal,
    ).toBeUndefined()
    expect((monotonic as unknown as { readonly toTemporal?: unknown }).toTemporal).toBeUndefined()
  })

  it('preserves the public constructor names of value types', () => {
    expect(Duration.name).toBe('Duration')
    expect(WallClockInstant.name).toBe('WallClockInstant')
    expect(MonotonicInstant.name).toBe('MonotonicInstant')
  })
})

describe.skipIf(!temporalAvailable)('Temporal conversions', () => {
  it('round-trips exact representable Duration values', () => {
    const cases: readonly (readonly [Temporal.Duration, bigint])[] = [
      [Temporal.Duration.from('PT0S'), 0n],
      [Temporal.Duration.from({ hours: 1, minutes: 30 }), 5_400_000_000_000n],
      [Temporal.Duration.from({ nanoseconds: 1 }), 1n],
      [Temporal.Duration.from({ microseconds: 1 }), 1_000n],
      [Temporal.Duration.from({ milliseconds: 100 }), 100_000_000n],
      [Temporal.Duration.from({ nanoseconds: 1e20 }), 100_000_000_000_000_000_000n],
      [
        Temporal.Duration.from({ seconds: 9007199254740991, nanoseconds: 999999999 }),
        9_007_199_254_740_991_999_999_999n,
      ],
    ]

    for (const [native, nanoseconds] of cases) {
      const duration = Duration.fromTemporal(native)
      expect(duration.nanoseconds).toBe(nanoseconds)
      const roundTripped = duration.toTemporal()
      expect(roundTripped).toBeInstanceOf(Temporal.Duration)
      expect(Duration.fromTemporal(roundTripped).equals(duration)).toBe(true)
    }
  })

  it('round-trips arbitrary representable Duration values', async () => {
    await assert(
      property(
        bigInt({ min: 0n, max: TEMPORAL_DURATION_LIMIT_NANOSECONDS - 1n }),
        (nanoseconds) => {
          const duration = Duration.nanoseconds(nanoseconds)
          expect(Duration.fromTemporal(duration.toTemporal()).equals(duration)).toBe(true)
        },
      ),
    )
  })

  it('rejects out-of-range Duration conversions without truncation', () => {
    const maximum = Duration.nanoseconds(TEMPORAL_DURATION_LIMIT_NANOSECONDS - 1n)
    const native = maximum.toTemporal()
    expect(native.seconds).toBe(9_007_199_254_740_991)
    expect(native.nanoseconds).toBe(999_999_999)
    expect(Duration.fromTemporal(native).equals(maximum)).toBe(true)

    for (const outOfRange of [
      Duration.nanoseconds(TEMPORAL_DURATION_LIMIT_NANOSECONDS),
      Duration.nanoseconds(TEMPORAL_DURATION_LIMIT_NANOSECONDS + 1n),
      Duration.seconds(2n ** 53n),
      Duration.weeks(10n ** 20n),
    ]) {
      expect(() => outOfRange.toTemporal()).toThrow(RangeError)
    }
  })

  it('rejects negative and calendar Temporal.Duration values', () => {
    expect(() => Duration.fromTemporal(Temporal.Duration.from({ seconds: -1 }))).toThrow(RangeError)
    expect(() => Duration.fromTemporal(Temporal.Duration.from({ nanoseconds: -1 }))).toThrow(
      RangeError,
    )

    for (const calendar of [
      Temporal.Duration.from({ years: 1 }),
      Temporal.Duration.from({ months: 1 }),
      Temporal.Duration.from({ weeks: 1 }),
      Temporal.Duration.from({ days: 1 }),
      Temporal.Duration.from({ days: 1, hours: 1 }),
    ]) {
      expect(() => Duration.fromTemporal(calendar)).toThrow(RangeError)
    }
  })

  it('uses native Temporal values even when own properties shadow their fields', () => {
    const day = Temporal.Duration.from({ days: 1 })
    Object.defineProperty(day, 'days', { value: 0 })
    expect(() => Duration.fromTemporal(day)).toThrow(RangeError)

    const instant = Temporal.Instant.fromEpochNanoseconds(12n)
    Object.defineProperty(instant, 'epochNanoseconds', { value: 0n })
    expect(WallClockInstant.fromTemporal(instant).epochNanoseconds).toBe(12n)
  })

  it('rejects non-native Temporal values for Duration and wall-clock instant conversions', () => {
    expect(() => Duration.fromTemporal({ seconds: 1 } as never)).toThrow(TypeError)
    expect(() =>
      Duration.fromTemporal({
        [Symbol.toStringTag]: 'Temporal.Duration',
        years: 0,
        months: 0,
        weeks: 0,
        days: 0,
        hours: 1,
        minutes: 0,
        seconds: 0,
        milliseconds: 0,
        microseconds: 0,
        nanoseconds: 0,
        sign: 1,
      } as never),
    ).toThrow(TypeError)
    expect(() => Duration.fromTemporal(Duration.seconds(1) as never)).toThrow(TypeError)
    expect(() => Duration.fromTemporal('PT1S' as never)).toThrow(TypeError)
    expect(() => WallClockInstant.fromTemporal({ epochNanoseconds: 0n } as never)).toThrow(
      TypeError,
    )
    expect(() =>
      WallClockInstant.fromTemporal({
        [Symbol.toStringTag]: 'Temporal.Instant',
        epochNanoseconds: 0n,
      } as never),
    ).toThrow(TypeError)
    expect(() =>
      WallClockInstant.fromTemporal(WallClockInstant.fromEpochNanoseconds(0n) as never),
    ).toThrow(TypeError)
    expect(() => WallClockInstant.fromTemporal(0 as never)).toThrow(TypeError)
    expect(() => WallClockInstant.fromTemporal('1970-01-01T00:00:00Z' as never)).toThrow(TypeError)
  })

  it('round-trips exact representable wall-clock instants', () => {
    for (const epochNanoseconds of [
      -TEMPORAL_INSTANT_LIMIT_NANOSECONDS,
      -123_456_789n,
      0n,
      123_456_789n,
      TEMPORAL_INSTANT_LIMIT_NANOSECONDS,
    ]) {
      const native = Temporal.Instant.fromEpochNanoseconds(epochNanoseconds)
      const wall = WallClockInstant.fromTemporal(native)
      expect(wall.epochNanoseconds).toBe(epochNanoseconds)
      const roundTripped = wall.toTemporal()
      expect(roundTripped).toBeInstanceOf(Temporal.Instant)
      expect(roundTripped.equals(native)).toBe(true)
      expect(WallClockInstant.fromTemporal(roundTripped).equals(wall)).toBe(true)
    }
  })

  it('round-trips arbitrary representable wall-clock instants', async () => {
    await assert(
      property(
        bigInt({
          min: -TEMPORAL_INSTANT_LIMIT_NANOSECONDS,
          max: TEMPORAL_INSTANT_LIMIT_NANOSECONDS,
        }),
        (epochNanoseconds) => {
          const wall = WallClockInstant.fromEpochNanoseconds(epochNanoseconds)
          expect(WallClockInstant.fromTemporal(wall.toTemporal()).equals(wall)).toBe(true)
        },
      ),
    )
    await assert(
      property(integer({ min: -1_000_000, max: 1_000_000 }), (epochNanoseconds) => {
        const wall = WallClockInstant.fromEpochNanoseconds(BigInt(epochNanoseconds))
        expect(wall.toTemporal().epochNanoseconds).toBe(BigInt(epochNanoseconds))
      }),
    )
  })

  it('rejects out-of-range wall-clock instant conversions without truncation', () => {
    for (const outOfRange of [
      TEMPORAL_INSTANT_LIMIT_NANOSECONDS + 1n,
      -TEMPORAL_INSTANT_LIMIT_NANOSECONDS - 1n,
      10n ** 30n,
      -(10n ** 30n),
    ]) {
      expect(() => WallClockInstant.fromEpochNanoseconds(outOfRange).toTemporal()).toThrow(
        RangeError,
      )
    }
  })
})
