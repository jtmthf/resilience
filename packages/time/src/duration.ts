import { decimalValue, type Rational } from './decimal.js'
import { divideRounding, type RoundingOptions } from './rounding.js'
import { requireTemporal } from './temporal.js'
import { exactNanoseconds, NANOSECONDS_PER } from './units.js'
import { formatDuration, parseDuration } from './duration-text.js'

/** A fixed unit of elapsed time. */
export type DurationUnit = keyof typeof NANOSECONDS_PER

const CONSTRUCT = Symbol('Duration.construct')
const MAX_TEMPORAL_DURATION_NANOSECONDS = 2n ** 53n * NANOSECONDS_PER.second

type TemporalDurationDeclaration = typeof globalThis extends {
  Temporal: { Duration: { prototype: infer Duration } }
}
  ? Duration
  : never

type HasTemporalDuration = [TemporalDurationDeclaration] extends [never] ? false : true

interface NativeTemporalDuration {
  readonly years: number
  readonly months: number
  readonly weeks: number
  readonly days: number
  readonly hours: number
  readonly minutes: number
  readonly seconds: number
  readonly milliseconds: number
  readonly microseconds: number
  readonly nanoseconds: number
  readonly sign: number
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
class DurationValue {
  readonly #nanoseconds: bigint

  /** A Duration of no elapsed time. */
  static readonly zero: Duration = new DurationValue(CONSTRUCT, 0n) as unknown as Duration

  private constructor(token: typeof CONSTRUCT, nanoseconds: bigint) {
    if (token !== CONSTRUCT) {
      throw new TypeError('Construct a Duration with a unit factory such as Duration.seconds()')
    }
    this.#nanoseconds = nanoseconds
    Object.freeze(this)
  }

  /** Reads another Duration's nanoseconds, rejecting anything else. */
  static #nanosecondsOf(value: Duration): bigint {
    if (typeof value !== 'object' || value === null || !(#nanoseconds in value)) {
      throw new TypeError(`Expected a Duration, received ${typeName(value)}`)
    }
    return value.#nanoseconds
  }

  /** Orders two Durations by length: -1, 0 or 1. Usable as a sort comparator. */
  static compare(this: void, left: Duration, right: Duration): -1 | 0 | 1 {
    const difference = DurationValue.#nanosecondsOf(left) - DurationValue.#nanosecondsOf(right)
    return difference < 0n ? -1 : difference > 0n ? 1 : 0
  }

  /** Reads ISO time (`PT1H30M`) or a compact sum (`1h 30m`) using w, d, h, m, s,
   * ms, us, µs or ns. Each term must resolve to whole nanoseconds. ISO
   * fractions are allowed only on the last field. Use compact d and w for
   * fixed days and weeks. */
  static parse(text: string): Duration {
    return new DurationValue(CONSTRUCT, parseDuration(text)) as unknown as Duration
  }

  static nanoseconds(quantity: number | bigint): Duration {
    return DurationValue.#of(quantity, NANOSECONDS_PER.nanosecond)
  }

  static microseconds(quantity: number | bigint): Duration {
    return DurationValue.#of(quantity, NANOSECONDS_PER.microsecond)
  }

  static milliseconds(quantity: number | bigint): Duration {
    return DurationValue.#of(quantity, NANOSECONDS_PER.millisecond)
  }

  static seconds(quantity: number | bigint): Duration {
    return DurationValue.#of(quantity, NANOSECONDS_PER.second)
  }

  static minutes(quantity: number | bigint): Duration {
    return DurationValue.#of(quantity, NANOSECONDS_PER.minute)
  }

  static hours(quantity: number | bigint): Duration {
    return DurationValue.#of(quantity, NANOSECONDS_PER.hour)
  }

  static days(quantity: number | bigint): Duration {
    return DurationValue.#of(quantity, NANOSECONDS_PER.day)
  }

  static weeks(quantity: number | bigint): Duration {
    return DurationValue.#of(quantity, NANOSECONDS_PER.week)
  }

  static #of(quantity: number | bigint, unit: bigint): Duration {
    const value = nonNegativeValue(quantity, 'Duration quantity')
    return new DurationValue(CONSTRUCT, exactNanoseconds(value, unit)) as unknown as Duration
  }

  /** The exact length in whole nanoseconds. */
  get nanoseconds(): bigint {
    return this.#nanoseconds
  }

  /** Returns a whole unit count. Supply a roundingMode if any remainder is possible. */
  toUnit(unit: DurationUnit, options?: RoundingOptions): bigint {
    if (typeof unit !== 'string' || !Object.hasOwn(NANOSECONDS_PER, unit)) {
      throw new RangeError('Unsupported Duration unit')
    }
    return divideRounding(
      this.#nanoseconds,
      NANOSECONDS_PER[unit],
      options,
      'Duration conversion',
      unit,
    )
  }

  /** Lossless ISO elapsed time, with days and weeks expressed in hours. */
  toString(): string {
    return formatDuration(this.#nanoseconds)
  }

  toJSON(): string {
    return this.toString()
  }

  /** Whether both Durations have the same length. */
  equals(other: Duration): boolean {
    return this.#nanoseconds === DurationValue.#nanosecondsOf(other)
  }

  /** The sum of both Durations. */
  add(other: Duration): Duration {
    return new DurationValue(
      CONSTRUCT,
      this.#nanoseconds + DurationValue.#nanosecondsOf(other),
    ) as unknown as Duration
  }

  /** The difference between both Durations. Throws a RangeError if `other` is longer. */
  subtract(other: Duration): Duration {
    const difference = this.#nanoseconds - DurationValue.#nanosecondsOf(other)
    if (difference < 0n) {
      throw new RangeError(
        'Duration subtraction underflowed; use saturatingSubtract() to clamp at zero',
      )
    }
    return new DurationValue(CONSTRUCT, difference) as unknown as Duration
  }

  /** The difference between both Durations, or zero if `other` is longer. */
  saturatingSubtract(other: Duration): Duration {
    const difference = this.#nanoseconds - DurationValue.#nanosecondsOf(other)
    return difference > 0n
      ? (new DurationValue(CONSTRUCT, difference) as unknown as Duration)
      : Duration.zero
  }

  /**
   * This Duration scaled by a finite, non-negative factor. Numbers are read by
   * their shortest decimal representation, so `multiply(0.1)` is one tenth.
   * Pass a roundingMode when the product is not a whole number of nanoseconds.
   */
  multiply(factor: number | bigint, options?: RoundingOptions): Duration {
    const { numerator, denominator } = nonNegativeValue(factor, 'Duration factor')
    return new DurationValue(
      CONSTRUCT,
      divideRounding(
        this.#nanoseconds * numerator,
        denominator,
        options,
        'Duration multiplication',
      ),
    ) as unknown as Duration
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
    return new DurationValue(
      CONSTRUCT,
      divideRounding(this.#nanoseconds * denominator, numerator, options, 'Duration division'),
    ) as unknown as Duration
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

/** A Duration, with direct Temporal conversion when Temporal is declared. */
export type Duration = DurationValue &
  (HasTemporalDuration extends true ? { toTemporal(): TemporalDurationDeclaration } : {})

/**
 * A finite, non-negative amount of elapsed time, held exactly as whole
 * nanoseconds.
 */
export const Duration: typeof DurationValue &
  (HasTemporalDuration extends true
    ? { fromTemporal(this: void, value: TemporalDurationDeclaration): Duration }
    : {}) = DurationValue as unknown as typeof DurationValue &
  (HasTemporalDuration extends true
    ? { fromTemporal(this: void, value: TemporalDurationDeclaration): Duration }
    : {})

function fromTemporalDuration(value: unknown): Duration {
  const temporal = requireTemporal()
  if (typeof value !== 'object' || value === null || !(value instanceof temporal.Duration)) {
    throw new TypeError(`Expected a Temporal.Duration, received ${typeName(value)}`)
  }
  const duration = value as NativeTemporalDuration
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
  return DurationValue.nanoseconds(nanoseconds)
}

function durationToTemporal(this: DurationValue): unknown {
  const temporal = requireTemporal()
  const nanoseconds = this.nanoseconds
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

Object.defineProperty(DurationValue.prototype, 'toTemporal', { value: durationToTemporal })
Object.defineProperty(DurationValue, 'fromTemporal', { value: fromTemporalDuration })

// Freezing the class also makes `Duration.zero` non-writable.
Object.freeze(DurationValue.prototype)
Object.freeze(DurationValue)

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
    throw new TypeError(`${label} must be a number or bigint, received ${typeName(value)}`)
  }
  if (!Number.isFinite(value) || value < 0) {
    throw new RangeError(`${label} must be finite and non-negative, received ${value}`)
  }
  if (value > Number.MAX_SAFE_INTEGER) {
    throw new RangeError(`${label} ${value} is not a safe integer; pass a bigint instead`)
  }
  return decimalValue(value)
}

function typeName(value: unknown): string {
  return value === null ? 'null' : typeof value
}
