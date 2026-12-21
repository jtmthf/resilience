import { describe, expect, it } from '@fixture/test-runner'
import { Duration } from '../src/index.js'

describe('Duration factories', () => {
  it('constructs each unit from nanoseconds through fixed weeks', () => {
    expect(Duration.nanoseconds(1).nanoseconds).toBe(1n)
    expect(Duration.microseconds(1).nanoseconds).toBe(1_000n)
    expect(Duration.milliseconds(1).nanoseconds).toBe(1_000_000n)
    expect(Duration.seconds(1).nanoseconds).toBe(1_000_000_000n)
    expect(Duration.minutes(1).nanoseconds).toBe(60_000_000_000n)
    expect(Duration.hours(1).nanoseconds).toBe(3_600_000_000_000n)
    expect(Duration.days(1).nanoseconds).toBe(86_400_000_000_000n)
    expect(Duration.weeks(1).nanoseconds).toBe(604_800_000_000_000n)
  })

  it('accepts zero, bigint quantities and fractions that resolve to whole nanoseconds', () => {
    expect(Duration.seconds(0).nanoseconds).toBe(0n)
    expect(Duration.seconds(-0).nanoseconds).toBe(0n)
    expect(Duration.weeks(10n ** 30n).nanoseconds).toBe(604_800n * 10n ** 39n)
    expect(Duration.milliseconds(1.5).nanoseconds).toBe(1_500_000n)
    expect(Duration.seconds(0.1).nanoseconds).toBe(100_000_000n)
    expect(Duration.microseconds(0.001).nanoseconds).toBe(1n)
    expect(Duration.seconds(1e-9).nanoseconds).toBe(1n)
    expect(Duration.hours(0.25).nanoseconds).toBe(900_000_000_000n)
    expect(Duration.nanoseconds(Number.MAX_SAFE_INTEGER).nanoseconds).toBe(9_007_199_254_740_991n)
  })

  it.each([
    ['a negative number', () => Duration.seconds(-1)],
    ['a negative fraction', () => Duration.seconds(-0.5)],
    ['a negative bigint', () => Duration.seconds(-1n)],
    ['NaN', () => Duration.seconds(Number.NaN)],
    ['positive infinity', () => Duration.seconds(Number.POSITIVE_INFINITY)],
    ['negative infinity', () => Duration.seconds(Number.NEGATIVE_INFINITY)],
    ['an unsafe integer', () => Duration.nanoseconds(Number.MAX_SAFE_INTEGER + 1)],
    ['a huge number', () => Duration.weeks(1e300)],
    ['a sub-nanosecond fraction', () => Duration.nanoseconds(0.5)],
    ['a sub-nanosecond fraction of a larger unit', () => Duration.seconds(1.0000000001)],
    ['the smallest subnormal', () => Duration.weeks(Number.MIN_VALUE)],
  ])('rejects %s with a RangeError', (_label, construct) => {
    expect(construct).toThrow(RangeError)
  })

  it('reports nonfinite quantities as nonfinite rather than unsafe', () => {
    expect(() => Duration.seconds(Number.NEGATIVE_INFINITY)).toThrow(/finite/)
    expect(() => Duration.seconds(Number.POSITIVE_INFINITY)).toThrow(/finite/)
  })

  it.each([
    ['a string', '1'],
    ['a boolean', true],
    ['undefined', undefined],
    ['null', null],
    ['a Duration', Duration.seconds(1)],
    ['a number object', Object(1)],
  ])('rejects %s quantity with a TypeError', (_label, quantity) => {
    expect(() => Duration.seconds(quantity as never)).toThrow(TypeError)
  })
})

describe('Duration comparison', () => {
  it('compares by value regardless of the unit used to construct it', () => {
    expect(Duration.minutes(1).equals(Duration.seconds(60))).toBe(true)
    expect(Duration.days(7).equals(Duration.weeks(1))).toBe(true)
    expect(Duration.seconds(1).equals(Duration.milliseconds(999))).toBe(false)
    expect(Duration.compare(Duration.seconds(1), Duration.milliseconds(1000))).toBe(0)
    expect(Duration.compare(Duration.seconds(1), Duration.seconds(2))).toBe(-1)
    expect(Duration.compare(Duration.seconds(2), Duration.seconds(1))).toBe(1)
  })

  it('sorts with Duration.compare as a comparator', () => {
    const sorted = [Duration.hours(1), Duration.zero, Duration.seconds(5)].sort(Duration.compare)
    expect(sorted.map((duration) => duration.nanoseconds)).toEqual([
      0n,
      5_000_000_000n,
      3_600_000_000_000n,
    ])
  })

  it('exposes zero as a Duration', () => {
    expect(Duration.zero.equals(Duration.nanoseconds(0))).toBe(true)
  })

  it('rejects values that are not Durations', () => {
    const fake = { nanoseconds: 1n }
    expect(() => Duration.seconds(1).equals(fake as never)).toThrow(TypeError)
    expect(() => Duration.seconds(1).equals(1 as never)).toThrow(TypeError)
    expect(() => Duration.compare(Duration.zero, 0 as never)).toThrow(TypeError)
    expect(() => Duration.compare(fake as never, Duration.zero)).toThrow(TypeError)
  })

  it('prevents implicit numeric coercion', () => {
    const one = Duration.seconds(1)
    const two = Duration.seconds(2)
    expect(() => +(one as never)).toThrow(TypeError)
    expect(() => (one as never) < (two as never)).toThrow(TypeError)
    expect(() => (one as never) + '').toThrow(TypeError)
    expect(() => one.valueOf()).toThrow(TypeError)
    expect(() => BigInt(one as never)).toThrow(TypeError)
  })

  it('cannot be constructed or mutated directly', () => {
    const DurationConstructor = Duration as unknown as new (value: bigint) => Duration
    expect(() => new DurationConstructor(1n)).toThrow(TypeError)
    const duration = Duration.seconds(1)
    expect(Object.isFrozen(duration)).toBe(true)
    expect(() => {
      ;(duration as { nanoseconds: bigint }).nanoseconds = 5n
    }).toThrow(TypeError)
    expect(duration.nanoseconds).toBe(1_000_000_000n)
  })

  it('keeps zero and the shared behavior immutable', () => {
    expect(() => {
      ;(Duration as { zero: Duration }).zero = Duration.seconds(5)
    }).toThrow(TypeError)
    expect(() => {
      Duration.prototype.valueOf = () => 1 as never
    }).toThrow(TypeError)
    expect(Duration.seconds(1).saturatingSubtract(Duration.minutes(1)).nanoseconds).toBe(0n)
  })
})

describe('Duration addition and subtraction', () => {
  it('adds and subtracts exactly, returning new Durations', () => {
    const base = Duration.hours(1)
    const sum = base.add(Duration.minutes(30))
    expect(sum.equals(Duration.minutes(90))).toBe(true)
    expect(base.equals(Duration.hours(1))).toBe(true)
    expect(Duration.seconds(1).subtract(Duration.nanoseconds(1)).nanoseconds).toBe(999_999_999n)
    expect(Duration.seconds(1).subtract(Duration.seconds(1)).equals(Duration.zero)).toBe(true)
  })

  it('throws a RangeError when subtraction would underflow', () => {
    expect(() => Duration.seconds(1).subtract(Duration.seconds(2))).toThrow(RangeError)
    expect(() => Duration.zero.subtract(Duration.nanoseconds(1))).toThrow(RangeError)
  })

  it('saturates at zero only when requested', () => {
    expect(Duration.seconds(1).saturatingSubtract(Duration.seconds(2)).equals(Duration.zero)).toBe(
      true,
    )
    expect(
      Duration.seconds(3).saturatingSubtract(Duration.seconds(1)).equals(Duration.seconds(2)),
    ).toBe(true)
  })

  it('rejects operands that are not Durations', () => {
    const one = Duration.seconds(1)
    expect(() => one.add(1 as never)).toThrow(TypeError)
    expect(() => one.subtract(1n as never)).toThrow(TypeError)
    expect(() => one.saturatingSubtract({ nanoseconds: 1n } as never)).toThrow(TypeError)
  })
})

describe('Duration multiplication', () => {
  it('multiplies exactly by non-negative numbers and bigints', () => {
    expect(Duration.seconds(1).multiply(3).equals(Duration.seconds(3))).toBe(true)
    expect(Duration.seconds(1).multiply(1.5).equals(Duration.milliseconds(1500))).toBe(true)
    expect(Duration.seconds(1).multiply(0.1).equals(Duration.milliseconds(100))).toBe(true)
    expect(Duration.seconds(1).multiply(0).equals(Duration.zero)).toBe(true)
    expect(Duration.weeks(10n ** 20n).multiply(10n ** 20n).nanoseconds).toBe(604_800n * 10n ** 49n)
    expect(Duration.nanoseconds(1).multiply(10n ** 300n).nanoseconds).toBe(10n ** 300n)
  })

  it('requires a rounding mode when the product is not a whole number of nanoseconds', () => {
    expect(() => Duration.nanoseconds(3).multiply(0.5)).toThrow(RangeError)
  })

  it.each([
    // [nanoseconds, factor, floor, ceil, trunc, halfEven]
    [3n, 0.5, 1n, 2n, 1n, 2n],
    [5n, 0.5, 2n, 3n, 2n, 2n],
    [1n, 0.3, 0n, 1n, 0n, 0n],
    [1n, 0.7, 0n, 1n, 0n, 1n],
    [1n, 0.5, 0n, 1n, 0n, 0n],
    [3n, 1.5, 4n, 5n, 4n, 4n],
    [7n, 0.5, 3n, 4n, 3n, 4n],
  ] as const)(
    'rounds %i ns × %d explicitly',
    // oxlint-disable-next-line max-params -- it.each passes one argument per column.
    (nanoseconds, factor, floor, ceil, trunc, halfEven) => {
      const duration = Duration.nanoseconds(nanoseconds)
      expect(duration.multiply(factor, { roundingMode: 'floor' }).nanoseconds).toBe(floor)
      expect(duration.multiply(factor, { roundingMode: 'ceil' }).nanoseconds).toBe(ceil)
      expect(duration.multiply(factor, { roundingMode: 'trunc' }).nanoseconds).toBe(trunc)
      expect(duration.multiply(factor, { roundingMode: 'halfEven' }).nanoseconds).toBe(halfEven)
    },
  )

  it.each([
    ['a negative number', -1],
    ['a negative bigint', -1n],
    ['NaN', Number.NaN],
    ['infinity', Number.POSITIVE_INFINITY],
    ['an unsafe integer', 2 ** 60],
  ])('rejects %s factor with a RangeError', (_label, factor) => {
    expect(() => Duration.seconds(1).multiply(factor)).toThrow(RangeError)
  })

  it('rejects factors and rounding modes of the wrong kind', () => {
    const one = Duration.seconds(1)
    expect(() => one.multiply('2' as never)).toThrow(TypeError)
    expect(() => one.multiply(Duration.seconds(2) as never)).toThrow(TypeError)
    expect(() => one.multiply(2, { roundingMode: 'halfUp' as never })).toThrow(RangeError)
    expect(() => one.multiply(2, null as never)).toThrow(TypeError)
  })
})

describe('Duration division', () => {
  it('divides exactly by finite positive numbers and bigints', () => {
    expect(Duration.seconds(1).divide(4).equals(Duration.milliseconds(250))).toBe(true)
    expect(Duration.seconds(1).divide(0.5).equals(Duration.seconds(2))).toBe(true)
    expect(Duration.seconds(1).divide(0.1).equals(Duration.seconds(10))).toBe(true)
    expect(
      Duration.weeks(10n ** 20n)
        .divide(10n ** 20n)
        .equals(Duration.weeks(1)),
    ).toBe(true)
    expect(Duration.zero.divide(3).equals(Duration.zero)).toBe(true)
  })

  it('requires a rounding mode when the quotient is not a whole number of nanoseconds', () => {
    expect(() => Duration.seconds(1).divide(3)).toThrow(RangeError)
  })

  it.each([
    // [nanoseconds, divisor, floor, ceil, trunc, halfEven]
    [1_000_000_000n, 3, 333_333_333n, 333_333_334n, 333_333_333n, 333_333_333n],
    [2_000_000_000n, 3, 666_666_666n, 666_666_667n, 666_666_666n, 666_666_667n],
    [5n, 2, 2n, 3n, 2n, 2n],
    [7n, 2n, 3n, 4n, 3n, 4n],
    [1n, 4, 0n, 1n, 0n, 0n],
    [1n, 10n ** 300n, 0n, 1n, 0n, 0n],
  ] as const)(
    'rounds %i ns ÷ %d explicitly',
    // oxlint-disable-next-line max-params -- it.each passes one argument per column.
    (nanoseconds, divisor, floor, ceil, trunc, halfEven) => {
      const duration = Duration.nanoseconds(nanoseconds)
      expect(duration.divide(divisor, { roundingMode: 'floor' }).nanoseconds).toBe(floor)
      expect(duration.divide(divisor, { roundingMode: 'ceil' }).nanoseconds).toBe(ceil)
      expect(duration.divide(divisor, { roundingMode: 'trunc' }).nanoseconds).toBe(trunc)
      expect(duration.divide(divisor, { roundingMode: 'halfEven' }).nanoseconds).toBe(halfEven)
    },
  )

  it.each([
    ['zero', 0],
    ['negative zero', -0],
    ['a zero bigint', 0n],
    ['a negative number', -2],
    ['a negative bigint', -2n],
    ['NaN', Number.NaN],
    ['infinity', Number.POSITIVE_INFINITY],
    ['an unsafe integer', 2 ** 60],
  ])('rejects %s divisor with a RangeError', (_label, divisor) => {
    expect(() => Duration.seconds(1).divide(divisor, { roundingMode: 'floor' })).toThrow(RangeError)
  })

  it('rejects divisors of the wrong kind', () => {
    expect(() => Duration.seconds(1).divide('2' as never)).toThrow(TypeError)
    expect(() => Duration.seconds(1).divide(Duration.seconds(1) as never)).toThrow(TypeError)
  })
})

describe('Duration.parse', () => {
  it('sums compact units exactly, including fractions beyond safe integer precision', () => {
    expect(Duration.parse('1h 30m').nanoseconds).toBe(5_400_000_000_000n)
    expect(Duration.parse('1w 0.5d 1s2ms3us4ns').nanoseconds).toBe(648_001_002_003_004n)
    expect(Duration.parse('9007199254740993.000000001s').nanoseconds).toBe(
      9007199254740993000000001n,
    )
  })
})

it('reads ISO elapsed time with a fraction on the smallest unit', () => {
  expect(Duration.parse('PT24H30M0.000000001S').nanoseconds).toBe(88_200_000_000_001n)
  expect(Duration.parse('PT1.5H').equals(Duration.minutes(90))).toBe(true)
  expect(Duration.parse('PT1H0,5M').equals(Duration.seconds(3630))).toBe(true)
})

it.each([
  '',
  ' ',
  '1',
  '1h 30',
  '-1s',
  '1s!',
  '1s junk 2m',
  '1mo',
  '1e3s',
  '0.5ns 0.5ns',
  'P',
  'PT',
  'P1Y',
  'P1M',
  'P1W',
  'P1DT1H',
  'PT1',
  'PT1S2M',
  'PT1H1H',
  'PT1.5H1M',
  'PT1.5M1S',
  'PT0.0000000001S',
  'PT1Sx',
])('rejects invalid Duration text %j', (input) => {
  expect(() => Duration.parse(input)).toThrow(RangeError)
})

it.each([
  [Duration.zero, 'PT0S'],
  [Duration.days(1), 'PT24H'],
  [Duration.nanoseconds(1), 'PT0.000000001S'],
  [Duration.parse('1h2m3s40ms'), 'PT1H2M3.04S'],
  [Duration.hours(9007199254740993n), 'PT9007199254740993H'],
] as const)('uses the same canonical ISO string for text and JSON (%s)', (duration, iso) => {
  expect(String(duration)).toBe(iso)
  expect(JSON.stringify(duration)).toBe(JSON.stringify(iso))
})

describe('Duration.toUnit', () => {
  it('returns exact bigint counts through fixed weeks', () => {
    const week = Duration.weeks(1)
    expect(week.toUnit('week')).toBe(1n)
    expect(week.toUnit('day')).toBe(7n)
    expect(week.toUnit('hour')).toBe(168n)
    expect(week.toUnit('minute')).toBe(10080n)
    expect(week.toUnit('second')).toBe(604800n)
    expect(week.toUnit('millisecond')).toBe(604800000n)
    expect(week.toUnit('microsecond')).toBe(604800000000n)
    expect(week.toUnit('nanosecond')).toBe(604800000000000n)
  })

  it('requires rounding even one nanosecond past an exact large value', () => {
    const large = 9007199254740993n
    const value = Duration.hours(large).add(Duration.nanoseconds(1))
    expect(() => value.toUnit('hour')).toThrow(/roundingMode/)
    expect(value.toUnit('hour', { roundingMode: 'floor' })).toBe(large)
    expect(value.toUnit('hour', { roundingMode: 'trunc' })).toBe(large)
    expect(value.toUnit('hour', { roundingMode: 'ceil' })).toBe(large + 1n)
    expect(Duration.seconds(90).toUnit('minute', { roundingMode: 'halfEven' })).toBe(2n)
    expect(Duration.seconds(150).toUnit('minute', { roundingMode: 'halfEven' })).toBe(2n)
  })
})
