import { Duration } from './duration.js'
import { requireTemporal } from './temporal.js'

const WALL_CONSTRUCT = Symbol('WallClockInstant.construct')
const MONOTONIC_CONSTRUCT = Symbol('MonotonicInstant.construct')
const MAX_TEMPORAL_INSTANT_NANOSECONDS = 8_640_000_000_000_000_000_000n

type TemporalInstantDeclaration = typeof globalThis extends {
  Temporal: { Instant: { prototype: infer Instant } }
}
  ? Instant
  : never

type HasTemporalInstant = [TemporalInstantDeclaration] extends [never] ? false : true

let constructMonotonicInstant: (timeline: object, nanoseconds: bigint) => MonotonicInstant = () => {
  throw new Error('MonotonicInstant is not initialized')
}

/**
 * A point on the external timeline, held exactly as signed nanoseconds since
 * the Unix epoch. Wall-clock instants are immutable and compare by value.
 *
 * A clock correction can move the wall-clock timeline in either direction, so
 * measure elapsed time with {@link MonotonicInstant} instead.
 */
class WallClockInstantValue {
  readonly #epochNanoseconds: bigint

  private constructor(token: typeof WALL_CONSTRUCT, epochNanoseconds: bigint) {
    if (token !== WALL_CONSTRUCT) {
      throw new TypeError(
        'Construct a WallClockInstant with WallClockInstant.fromEpochNanoseconds()',
      )
    }
    this.#epochNanoseconds = epochNanoseconds
    Object.freeze(this)
  }

  /** Creates a wall-clock instant from exact signed nanoseconds since the Unix epoch. */
  static fromEpochNanoseconds(epochNanoseconds: bigint): WallClockInstant {
    return new WallClockInstantValue(
      WALL_CONSTRUCT,
      wallNanoseconds(epochNanoseconds),
    ) as unknown as WallClockInstant
  }

  /** Reads the exact signed nanoseconds since the Unix epoch. */
  get epochNanoseconds(): bigint {
    return this.#epochNanoseconds
  }

  /** Orders two wall-clock instants: -1, 0 or 1. Usable as a sort comparator. */
  static compare(this: void, left: WallClockInstant, right: WallClockInstant): -1 | 0 | 1 {
    return compareNanoseconds(
      WallClockInstantValue.#nanosecondsOf(left),
      WallClockInstantValue.#nanosecondsOf(right),
    )
  }

  static #nanosecondsOf(value: WallClockInstant): bigint {
    if (typeof value !== 'object' || value === null || !(#epochNanoseconds in value)) {
      throw new TypeError(`Expected a WallClockInstant, received ${describe(value)}`)
    }
    return value.#epochNanoseconds
  }

  /** Whether both wall-clock instants name the same point in time. */
  equals(other: WallClockInstant): boolean {
    return this.#epochNanoseconds === WallClockInstantValue.#nanosecondsOf(other)
  }

  /** The wall-clock instant this Duration later. */
  add(duration: Duration): WallClockInstant {
    return new WallClockInstantValue(
      WALL_CONSTRUCT,
      this.#epochNanoseconds + durationNanoseconds(duration),
    ) as unknown as WallClockInstant
  }

  /** The wall-clock instant this Duration earlier. */
  subtract(duration: Duration): WallClockInstant {
    return new WallClockInstantValue(
      WALL_CONSTRUCT,
      this.#epochNanoseconds - durationNanoseconds(duration),
    ) as unknown as WallClockInstant
  }

  /** The Duration elapsed from `earlier` to this instant. Throws a RangeError if `earlier` is later. */
  since(earlier: WallClockInstant): Duration {
    return elapsedDuration(
      this.#epochNanoseconds - WallClockInstantValue.#nanosecondsOf(earlier),
      'Wall-clock instant difference is negative; the other instant is later',
    )
  }

  /** The Duration until `later`. Throws a RangeError if `later` is earlier. */
  until(later: WallClockInstant): Duration {
    return elapsedDuration(
      WallClockInstantValue.#nanosecondsOf(later) - this.#epochNanoseconds,
      'Wall-clock instant difference is negative; the other instant is earlier',
    )
  }

  /**
   * Always throws: compare wall-clock instants with `equals` or
   * `WallClockInstant.compare` rather than relational operators or numeric
   * coercion.
   */
  valueOf(): never {
    throw new TypeError(
      'A WallClockInstant cannot be implicitly converted to a number; use equals() or WallClockInstant.compare()',
    )
  }
}

/** A wall-clock instant, with direct Temporal conversion when Temporal is declared. */
export type WallClockInstant = WallClockInstantValue &
  (HasTemporalInstant extends true ? { toTemporal(): TemporalInstantDeclaration } : {})

/**
 * A point on the external timeline, held exactly as signed nanoseconds since
 * the Unix epoch. Wall-clock instants are immutable and compare by value.
 */
export const WallClockInstant: typeof WallClockInstantValue &
  (HasTemporalInstant extends true
    ? { fromTemporal(this: void, value: TemporalInstantDeclaration): WallClockInstant }
    : {}) = WallClockInstantValue as unknown as typeof WallClockInstantValue &
  (HasTemporalInstant extends true
    ? { fromTemporal(this: void, value: TemporalInstantDeclaration): WallClockInstant }
    : {})

function wallClockInstantFromTemporal(value: unknown): WallClockInstant {
  const temporal = requireTemporal()
  if (typeof value !== 'object' || value === null || !(value instanceof temporal.Instant)) {
    throw new TypeError(`Expected a Temporal.Instant, received ${describe(value)}`)
  }
  const instant = value as { readonly epochNanoseconds: bigint }
  return WallClockInstantValue.fromEpochNanoseconds(instant.epochNanoseconds)
}

function wallClockInstantToTemporal(this: WallClockInstantValue): unknown {
  const temporal = requireTemporal()
  const epochNanoseconds = this.epochNanoseconds
  if (
    epochNanoseconds < -MAX_TEMPORAL_INSTANT_NANOSECONDS ||
    epochNanoseconds > MAX_TEMPORAL_INSTANT_NANOSECONDS
  ) {
    throw new RangeError('Wall-clock instant is out of range for Temporal.Instant')
  }
  return temporal.Instant.fromEpochNanoseconds(epochNanoseconds)
}

Object.defineProperty(WallClockInstantValue.prototype, 'toTemporal', {
  value: wallClockInstantToTemporal,
})
Object.defineProperty(WallClockInstantValue, 'fromTemporal', {
  value: wallClockInstantFromTemporal,
})

Object.freeze(WallClockInstantValue.prototype)
Object.freeze(WallClockInstantValue)

/**
 * A point on one clock's nondecreasing timeline, held exactly as whole
 * nanoseconds from that clock's origin. Monotonic instants are immutable and
 * can only be compared or measured with instants from the same timeline.
 */
export class MonotonicInstant {
  readonly #nanoseconds: bigint
  readonly #timeline: object

  private constructor(token: typeof MONOTONIC_CONSTRUCT, timeline: object, nanoseconds: bigint) {
    if (token !== MONOTONIC_CONSTRUCT) {
      throw new TypeError('Construct a MonotonicInstant with a MonotonicTimeline')
    }
    this.#nanoseconds = nanoseconds
    this.#timeline = timeline
    Object.freeze(this)
  }

  static {
    constructMonotonicInstant = (timeline, nanoseconds) =>
      new MonotonicInstant(MONOTONIC_CONSTRUCT, timeline, nanoseconds)
  }

  /** Reads the exact nanoseconds from the timeline's origin. */
  get nanoseconds(): bigint {
    return this.#nanoseconds
  }

  /** Orders two instants on the same timeline: -1, 0 or 1. Usable as a sort comparator. */
  static compare(this: void, left: MonotonicInstant, right: MonotonicInstant): -1 | 0 | 1 {
    const leftParts = MonotonicInstant.#partsOf(left)
    const rightParts = MonotonicInstant.#partsOf(right)
    assertSameTimeline(leftParts.timeline, rightParts.timeline)
    return compareNanoseconds(leftParts.nanoseconds, rightParts.nanoseconds)
  }

  static #partsOf(value: MonotonicInstant): {
    readonly timeline: object
    readonly nanoseconds: bigint
  } {
    if (typeof value !== 'object' || value === null || !(#nanoseconds in value)) {
      throw new TypeError(`Expected a MonotonicInstant, received ${describe(value)}`)
    }
    return { timeline: value.#timeline, nanoseconds: value.#nanoseconds }
  }

  /** Whether both instants name the same point on the same timeline. */
  equals(other: MonotonicInstant): boolean {
    const parts = MonotonicInstant.#partsOf(other)
    assertSameTimeline(this.#timeline, parts.timeline)
    return this.#nanoseconds === parts.nanoseconds
  }

  /** The instant this Duration later on the same timeline. */
  add(duration: Duration): MonotonicInstant {
    return new MonotonicInstant(
      MONOTONIC_CONSTRUCT,
      this.#timeline,
      this.#nanoseconds + durationNanoseconds(duration),
    )
  }

  /** The instant this Duration earlier on the same timeline. Throws a RangeError before the origin. */
  subtract(duration: Duration): MonotonicInstant {
    const difference = this.#nanoseconds - durationNanoseconds(duration)
    if (difference < 0n) {
      throw new RangeError('Monotonic instant subtraction underflowed the timeline origin')
    }
    return new MonotonicInstant(MONOTONIC_CONSTRUCT, this.#timeline, difference)
  }

  /** The Duration elapsed from `earlier` to this instant on the same timeline. */
  since(earlier: MonotonicInstant): Duration {
    const parts = MonotonicInstant.#partsOf(earlier)
    assertSameTimeline(this.#timeline, parts.timeline)
    return elapsedDuration(
      this.#nanoseconds - parts.nanoseconds,
      'Monotonic instant difference is negative; the other instant is later',
    )
  }

  /** The Duration until `later` on the same timeline. */
  until(later: MonotonicInstant): Duration {
    const parts = MonotonicInstant.#partsOf(later)
    assertSameTimeline(this.#timeline, parts.timeline)
    return elapsedDuration(
      parts.nanoseconds - this.#nanoseconds,
      'Monotonic instant difference is negative; the other instant is earlier',
    )
  }

  /**
   * Always throws: compare monotonic instants with `equals` or
   * `MonotonicInstant.compare` rather than relational operators or numeric
   * coercion.
   */
  valueOf(): never {
    throw new TypeError(
      'A MonotonicInstant cannot be implicitly converted to a number; use equals() or MonotonicInstant.compare()',
    )
  }
}

Object.freeze(MonotonicInstant.prototype)
Object.freeze(MonotonicInstant)

/** A source of readings on one external wall-clock timeline and one monotonic timeline. */
export interface Clock {
  /** Reads the external wall-clock timeline. */
  wallNow(): WallClockInstant
  /** Reads this clock's nondecreasing monotonic timeline. */
  monotonicNow(): MonotonicInstant
}

/**
 * One monotonic timeline. Instants created by the same timeline can be
 * compared and measured; instants from different timelines cannot.
 */
export interface MonotonicTimeline {
  /** Creates a monotonic instant at `nanoseconds` from this timeline's origin. */
  instant(nanoseconds: bigint): MonotonicInstant
}

/**
 * Creates an independent monotonic timeline. Give each controlled clock, host
 * adapter or virtual time source its own timeline so readings from different
 * sources cannot be mixed accidentally.
 */
export function createMonotonicTimeline(): MonotonicTimeline {
  const timeline = Object.freeze({})
  return Object.freeze({
    instant(nanoseconds: bigint): MonotonicInstant {
      return constructMonotonicInstant(timeline, monotonicNanoseconds(nanoseconds))
    },
  })
}

function wallNanoseconds(value: unknown): bigint {
  if (typeof value !== 'bigint') {
    throw new TypeError(`Expected epoch nanoseconds as a bigint, received ${describe(value)}`)
  }
  return value
}

function monotonicNanoseconds(value: unknown): bigint {
  if (typeof value !== 'bigint') {
    throw new TypeError(`Expected monotonic nanoseconds as a bigint, received ${describe(value)}`)
  }
  if (value < 0n) {
    throw new RangeError(`Monotonic instant must not be negative, received ${value}`)
  }
  return value
}

function durationNanoseconds(value: Duration): bigint {
  if (!(value instanceof Duration)) {
    throw new TypeError(`Expected a Duration, received ${describe(value)}`)
  }
  return value.nanoseconds
}

function compareNanoseconds(left: bigint, right: bigint): -1 | 0 | 1 {
  return left < right ? -1 : left > right ? 1 : 0
}

function elapsedDuration(difference: bigint, negativeMessage: string): Duration {
  if (difference < 0n) {
    throw new RangeError(negativeMessage)
  }
  return Duration.nanoseconds(difference)
}

function assertSameTimeline(left: object, right: object): void {
  if (left !== right) {
    throw new RangeError('Cannot compare or measure monotonic instants from different timelines')
  }
}

function describe(value: unknown): string {
  return value === null ? 'null' : typeof value
}
