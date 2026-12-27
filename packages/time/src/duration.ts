import { decimalValue, type Rational } from '@resiliencejs/decimal'
import { difference, sum, toCount, type Count } from './count.js'
import { describeType } from './describe-type.js'
import { divideRounding, type RoundingOptions } from './rounding.js'
import { requireTemporal, type TemporalValue, type TemporalReceiver } from './temporal.js'
import { exactNanoseconds, NANOSECONDS_PER } from './units.js'
import { formatDuration, parseDuration } from './duration-text.js'

/** A fixed unit of elapsed time. */
export type DurationUnit = keyof typeof NANOSECONDS_PER

/** A Duration, or text parsed with `Duration.parse` when constructed. */
export type DurationInput = Duration | string

const CONSTRUCT = Symbol('Duration.construct')
const MAX_TEMPORAL_DURATION_NANOSECONDS = 2n ** 53n * NANOSECONDS_PER.second

type TemporalDuration = TemporalValue<'Duration'>

let construct: (count: Count) => Duration = () => {
  throw new Error('Duration is not initialized')
}
let read: (value: unknown) => Count = () => {
  throw new Error('Duration is not initialized')
}

/** Creates a Duration from a count already known to be non-negative. */
export function durationOf(count: Count): Duration {
  return construct(count)
}

/** Reads a Duration's count, rejecting anything else. */
export function countOf(value: unknown): Count {
  return read(value)
}

/**
 * A finite, non-negative amount of elapsed time, held exactly as whole
 * nanoseconds. Durations are immutable and compare by value.
 *
 * Create one with a unit factory from `Duration.nanoseconds()` through
 * `Duration.weeks()`. A day is always 24 hours and a week seven days. Each
 * factory accepts a non-negative bigint or a finite, non-negative safe number.
 * Numbers are read by their shortest decimal representation, so
 * `Duration.seconds(0.1)` is exactly 100 milliseconds. A quantity that does
 * not resolve to whole nanoseconds is rejected.
 */
export class Duration {
  readonly #count: Count

  /** A Duration of no elapsed time. */
  static readonly zero: Duration = new Duration(CONSTRUCT, 0)

  private constructor(token: typeof CONSTRUCT, count: Count) {
    if (token !== CONSTRUCT) {
      throw new TypeError('Construct a Duration with a unit factory such as Duration.seconds()')
    }
    this.#count = count
    Object.freeze(this)
  }

  static {
    construct = (count: Count): Duration => new Duration(CONSTRUCT, count)
    read = (value: unknown): Count => {
      if (typeof value !== 'object' || value === null || !(#count in value)) {
        throw new TypeError(`Expected a Duration, received ${describeType(value)}`)
      }
      return value.#count
    }
  }

  /** Converts a native Temporal.Duration without rounding. */
  static fromTemporal(this: void, value: TemporalDuration): Duration {
    const temporal = requireTemporal()
    // The native getter checks the brand across realms. Duration.from alone also accepts bags.
    try {
      Reflect.get(temporal.Duration.prototype, 'sign', value)
    } catch {
      throw new TypeError(`Expected a Temporal.Duration, received ${describeType(value)}`)
    }
    // Copy from internal slots so own properties cannot hide calendar fields.
    const duration = temporal.Duration.from(value)
    if (
      duration.years !== 0 ||
      duration.months !== 0 ||
      duration.weeks !== 0 ||
      duration.days !== 0
    ) {
      throw new RangeError(
        'Temporal.Duration calendar components have no fixed length; resolve years, months, weeks and days before converting',
      )
    }
    if (duration.sign < 0) {
      throw new RangeError('Temporal.Duration must not be negative')
    }
    const nanoseconds =
      BigInt(duration.hours) * NANOSECONDS_PER.hour +
      BigInt(duration.minutes) * NANOSECONDS_PER.minute +
      BigInt(duration.seconds) * NANOSECONDS_PER.second +
      BigInt(duration.milliseconds) * NANOSECONDS_PER.millisecond +
      BigInt(duration.microseconds) * NANOSECONDS_PER.microsecond +
      BigInt(duration.nanoseconds) * NANOSECONDS_PER.nanosecond
    return Duration.nanoseconds(nanoseconds)
  }

  /** Converts to a native Temporal.Duration when available. */
  toTemporal(this: TemporalReceiver<Duration, TemporalDuration>): TemporalDuration {
    const temporal = requireTemporal()
    const { nanoseconds } = this
    if (nanoseconds >= MAX_TEMPORAL_DURATION_NANOSECONDS) {
      throw new RangeError('Duration is out of range for Temporal.Duration')
    }
    const seconds = nanoseconds / NANOSECONDS_PER.second
    const remainder = nanoseconds % NANOSECONDS_PER.second
    return temporal.Duration.from({
      seconds: Number(seconds),
      nanoseconds: Number(remainder),
    })
  }

  /** Orders two Durations by length: -1, 0 or 1. Usable as a sort comparator. */
  static compare(this: void, left: Duration, right: Duration): -1 | 0 | 1 {
    const leftCount = countOf(left)
    const rightCount = countOf(right)
    if (leftCount < rightCount) return -1
    if (leftCount > rightCount) return 1
    return 0
  }

  /** Reads ISO time (`PT1H30M`) or a compact sum (`1h 30m`) using w, d, h, m, s,
   * ms, us, µs or ns. Each term must resolve to whole nanoseconds. ISO
   * fractions are allowed only on the last field. Use compact d and w for
   * fixed days and weeks. */
  static parse(text: string): Duration {
    return new Duration(CONSTRUCT, toCount(parseDuration(text)))
  }

  static nanoseconds(quantity: number | bigint): Duration {
    return Duration.#of(quantity, NANOSECONDS_PER.nanosecond)
  }

  static microseconds(quantity: number | bigint): Duration {
    return Duration.#of(quantity, NANOSECONDS_PER.microsecond)
  }

  static milliseconds(quantity: number | bigint): Duration {
    return Duration.#of(quantity, NANOSECONDS_PER.millisecond)
  }

  static seconds(quantity: number | bigint): Duration {
    return Duration.#of(quantity, NANOSECONDS_PER.second)
  }

  static minutes(quantity: number | bigint): Duration {
    return Duration.#of(quantity, NANOSECONDS_PER.minute)
  }

  static hours(quantity: number | bigint): Duration {
    return Duration.#of(quantity, NANOSECONDS_PER.hour)
  }

  static days(quantity: number | bigint): Duration {
    return Duration.#of(quantity, NANOSECONDS_PER.day)
  }

  static weeks(quantity: number | bigint): Duration {
    return Duration.#of(quantity, NANOSECONDS_PER.week)
  }

  static #of(quantity: number | bigint, unit: bigint): Duration {
    const value = nonNegativeValue(quantity, 'Duration quantity')
    return new Duration(CONSTRUCT, toCount(exactNanoseconds(value, unit)))
  }

  /** The exact length in whole nanoseconds. */
  get nanoseconds(): bigint {
    return BigInt(this.#count)
  }

  /** Returns a whole unit count. Supply a roundingMode if any remainder is possible. */
  toUnit(unit: DurationUnit, options?: RoundingOptions): bigint {
    if (typeof unit !== 'string' || !Object.hasOwn(NANOSECONDS_PER, unit)) {
      throw new RangeError('Unsupported Duration unit')
    }
    return divideRounding({
      numerator: this.nanoseconds,
      denominator: NANOSECONDS_PER[unit],
      options,
      operation: 'Duration conversion',
      unit,
    })
  }

  /** Lossless ISO elapsed time, with days and weeks expressed in hours. */
  toString(): string {
    return formatDuration(this.nanoseconds)
  }

  toJSON(): string {
    return this.toString()
  }

  /** Whether both Durations have the same length. */
  equals(other: Duration): boolean {
    return this.#count === countOf(other)
  }

  /** The sum of both Durations. */
  add(other: Duration): Duration {
    return new Duration(CONSTRUCT, sum(this.#count, countOf(other)))
  }

  /** The difference between both Durations. Throws a RangeError if `other` is longer. */
  subtract(other: Duration): Duration {
    const rest = difference(this.#count, countOf(other))
    if (rest < 0) {
      throw new RangeError(
        'Duration subtraction underflowed; use saturatingSubtract() to clamp at zero',
      )
    }
    return new Duration(CONSTRUCT, rest)
  }

  /** The difference between both Durations, or zero if `other` is longer. */
  saturatingSubtract(other: Duration): Duration {
    const rest = difference(this.#count, countOf(other))
    return rest > 0 ? new Duration(CONSTRUCT, rest) : Duration.zero
  }

  /**
   * This Duration scaled by a finite, non-negative factor. Numbers are read by
   * their shortest decimal representation, so `multiply(0.1)` is one tenth.
   * Pass a roundingMode when the product is not a whole number of nanoseconds.
   */
  multiply(factor: number | bigint, options?: RoundingOptions): Duration {
    const { numerator, denominator } = nonNegativeValue(factor, 'Duration factor')
    return new Duration(
      CONSTRUCT,
      toCount(
        divideRounding({
          numerator: this.nanoseconds * numerator,
          denominator,
          options,
          operation: 'Duration multiplication',
        }),
      ),
    )
  }

  /**
   * This Duration divided by a finite, positive divisor. Numbers are read by
   * their shortest decimal representation. Pass a roundingMode when the
   * quotient is not a whole number of nanoseconds.
   */
  divide(divisor: number | bigint, options?: RoundingOptions): Duration {
    const { numerator, denominator } = nonNegativeValue(divisor, 'Duration divisor')
    if (numerator === 0n) {
      throw new RangeError('Duration divisor must be positive')
    }
    return new Duration(
      CONSTRUCT,
      toCount(
        divideRounding({
          numerator: this.nanoseconds * denominator,
          denominator: numerator,
          options,
          operation: 'Duration division',
        }),
      ),
    )
  }

  /**
   * Always throws: compare Durations with `equals` or `Duration.compare`
   * rather than relational operators or numeric coercion.
   */
  valueOf(): never {
    throw new TypeError(
      'A Duration cannot be implicitly converted to a number; use equals() or Duration.compare()',
    )
  }
}

// Freezing the class also makes `Duration.zero` non-writable.
Object.freeze(Duration.prototype)
Object.freeze(Duration)

/**
 * Reads a non-negative scalar exactly. Numbers must be finite safe values and
 * are read by their shortest decimal representation; use a bigint for larger
 * integers.
 */
function nonNegativeValue(value: number | bigint, label: string): Rational {
  if (typeof value === 'bigint') {
    if (value < 0n) {
      throw new RangeError(`${label} must not be negative, received ${value}`)
    }
    return { numerator: value, denominator: 1n }
  }
  if (typeof value !== 'number') {
    throw new TypeError(`${label} must be a number or bigint, received ${describeType(value)}`)
  }
  if (!Number.isFinite(value) || value < 0) {
    throw new RangeError(`${label} must be finite and non-negative, received ${value}`)
  }
  if (value > Number.MAX_SAFE_INTEGER) {
    throw new RangeError(`${label} ${value} is not a safe integer; pass a bigint instead`)
  }
  return decimalValue(value)
}
