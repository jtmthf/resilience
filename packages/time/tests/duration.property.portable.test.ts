import { assert, bigInt, constantFrom, integer, property, tuple } from 'fast-check'
import { describe, expect, it } from '@fixture/test-runner'
import { Duration, type RoundingMode } from '../src/index.js'

const LARGE = 2n ** 200n
const nanoseconds = bigInt({ min: 0n, max: LARGE })
const duration = nanoseconds.map((value) => Duration.nanoseconds(value))
const positive = bigInt({ min: 1n, max: 2n ** 80n })
const roundingMode = constantFrom<RoundingMode>('floor', 'ceil', 'trunc', 'halfEven')

describe('Duration arithmetic properties', () => {
  it('adds commutatively and associatively with zero as identity', async () => {
    await assert(
      // oxlint-disable-next-line max-params -- fast-check passes one argument per generator.
      property(duration, duration, duration, (a, b, c) => {
        expect(a.add(b).equals(b.add(a))).toBe(true)
        expect(
          a
            .add(b)
            .add(c)
            .equals(a.add(b.add(c))),
        ).toBe(true)
        expect(a.add(Duration.zero).equals(a)).toBe(true)
      }),
    )
  })

  it('undoes addition with subtraction', async () => {
    await assert(
      property(duration, duration, (a, b) => {
        expect(a.add(b).subtract(b).equals(a)).toBe(true)
      }),
    )
  })

  it('throws on underflow unless saturation is requested', async () => {
    await assert(
      property(nanoseconds, nanoseconds, (a, b) => {
        const left = Duration.nanoseconds(a)
        const right = Duration.nanoseconds(b)
        if (b > a) {
          expect(() => left.subtract(right)).toThrow(RangeError)
          expect(left.saturatingSubtract(right).equals(Duration.zero)).toBe(true)
        } else {
          expect(left.subtract(right).nanoseconds).toBe(a - b)
          expect(left.saturatingSubtract(right).nanoseconds).toBe(a - b)
        }
      }),
    )
  })

  it('orders Durations by their exact nanosecond values', async () => {
    await assert(
      property(nanoseconds, nanoseconds, (a, b) => {
        const expected = a < b ? -1 : a > b ? 1 : 0
        const left = Duration.nanoseconds(a)
        const right = Duration.nanoseconds(b)
        expect(Duration.compare(left, right)).toBe(expected)
        expect(Duration.compare(right, left)).toBe(-expected || 0)
        expect(left.equals(right)).toBe(a === b)
      }),
    )
  })

  it('agrees across units for whole and decimal quantities', async () => {
    await assert(
      property(bigInt({ min: 0n, max: LARGE }), (n) => {
        expect(Duration.weeks(n).equals(Duration.days(n * 7n))).toBe(true)
        expect(Duration.days(n).equals(Duration.hours(n * 24n))).toBe(true)
        expect(Duration.seconds(n).equals(Duration.milliseconds(n * 1000n))).toBe(true)
      }),
    )
    // Up to 15 significant digits, a decimal survives a round trip through a number.
    await assert(
      property(integer({ min: 0, max: 999_999_999_999_999 }), (micros) => {
        expect(Duration.milliseconds(micros / 1000).equals(Duration.microseconds(micros))).toBe(
          true,
        )
      }),
    )
  })

  it('reverses exact multiplication with division', async () => {
    await assert(
      property(duration, positive, (d, k) => {
        expect(d.multiply(k).divide(k).equals(d)).toBe(true)
      }),
    )
  })

  it('rounds an inexact quotient to an adjacent whole nanosecond as requested', async () => {
    await assert(
      // oxlint-disable-next-line max-params -- fast-check passes one argument per generator.
      property(nanoseconds, positive, roundingMode, (n, k, mode) => {
        const result = Duration.nanoseconds(n).divide(k, { roundingMode: mode }).nanoseconds
        expectRounded(result, { numerator: n, denominator: k, mode })
      }),
    )
  })

  it('rounds products with decimal factors as requested', async () => {
    await assert(
      property(
        nanoseconds,
        integer({ min: 0, max: 1_000_000_000 }),
        integer({ min: 0, max: 6 }),
        roundingMode,
        // oxlint-disable-next-line max-params -- fast-check passes one argument per generator.
        (n, digits, scale, mode) => {
          // Up to 15 significant digits, this number reads back as exactly digits / 10^scale.
          const factor = digits / 10 ** scale
          const result = Duration.nanoseconds(n).multiply(factor, {
            roundingMode: mode,
          }).nanoseconds
          expectRounded(result, {
            numerator: n * BigInt(digits),
            denominator: 10n ** BigInt(scale),
            mode,
          })
        },
      ),
    )
  })

  it('throws without a rounding mode exactly when the result is inexact', async () => {
    await assert(
      property(tuple(nanoseconds, positive), ([n, k]) => {
        const d = Duration.nanoseconds(n)
        if (n % k === 0n) {
          expect(d.divide(k).nanoseconds).toBe(n / k)
        } else {
          expect(() => d.divide(k)).toThrow(RangeError)
        }
      }),
    )
  })
})

/** Asserts `result` is `numerator / denominator` rounded by `mode`, from the definition of each mode. */
function expectRounded(
  result: bigint,
  {
    numerator,
    denominator,
    mode,
  }: {
    numerator: bigint
    denominator: bigint
    mode: RoundingMode
  },
): void {
  const atOrBelow = result * denominator <= numerator
  const nextIsAbove = (result + 1n) * denominator > numerator
  const atOrAbove = result * denominator >= numerator
  const previousIsBelow = (result - 1n) * denominator < numerator
  switch (mode) {
    case 'floor':
    case 'trunc':
      expect(atOrBelow && nextIsAbove).toBe(true)
      break
    case 'ceil':
      expect(atOrAbove && previousIsBelow).toBe(true)
      break
    case 'halfEven': {
      const error = result * denominator - numerator
      const twiceError = 2n * (error < 0n ? -error : error)
      expect(twiceError <= denominator).toBe(true)
      if (twiceError === denominator) {
        expect(result % 2n).toBe(0n)
      }
      break
    }
  }
}

it('round-trips compact, ISO and JSON Durations without losing nanoseconds', async () => {
  await assert(
    property(nanoseconds, (value) => {
      const parsed = Duration.parse(`${value}ns`)
      expect(parsed.nanoseconds).toBe(value)
      expect(Duration.parse(parsed.toString()).nanoseconds).toBe(value)
      expect(JSON.stringify(parsed)).toBe(JSON.stringify(parsed.toString()))
    }),
  )
})
