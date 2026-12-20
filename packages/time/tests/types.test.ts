import { describe, expect, expectTypeOf, it } from 'vitest'
import { Duration, type RoundingMode, type RoundingOptions } from '../src/index.js'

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

describe('Duration type contract', () => {
  it('exposes factories, exact readings and arithmetic over Durations', () => {
    const duration = Duration.milliseconds(1.5)
    expect(duration.nanoseconds).toBe(1_500_000n)
    expectTypeOf<typeof Duration.seconds>().parameter(0).toEqualTypeOf<number | bigint>()
    expectTypeOf<typeof Duration.seconds>().returns.toEqualTypeOf<Duration>()
    expectTypeOf(Duration.parse('1s')).toEqualTypeOf<Duration>()
    expectTypeOf(duration.toUnit('microsecond')).toEqualTypeOf<bigint>()
    expectTypeOf(duration.nanoseconds).toEqualTypeOf<bigint>()
    expectTypeOf<Duration['add']>().parameter(0).toEqualTypeOf<Duration>()
    expectTypeOf<Duration['multiply']>().parameter(1).toEqualTypeOf<RoundingOptions | undefined>()
    expectTypeOf(Duration.compare).returns.toEqualTypeOf<-1 | 0 | 1>()
    expectTypeOf<RoundingMode>().toEqualTypeOf<'floor' | 'ceil' | 'trunc' | 'halfEven'>()
  })
})
