import { difference, sum, toCount, type Count } from './count.js'
import { describeType } from './describe-type.js'
import { countOf, Duration, durationOf } from './duration.js'
import { requireTemporal, type TemporalValue, type TemporalReceiver } from './temporal.js'

const WALL_CONSTRUCT = Symbol('WallClockInstant.construct')
const MONOTONIC_CONSTRUCT = Symbol('MonotonicInstant.construct')
const MAX_TEMPORAL_INSTANT_NANOSECONDS = 8_640_000_000_000_000_000_000n

type TemporalInstant = TemporalValue<'Instant'>

let constructMonotonicInstant: (timeline: object, count: Count) => MonotonicInstant = () => {
  throw new Error('MonotonicInstant is not initialized')
}
let untilInstant: (target: MonotonicInstant, now: MonotonicInstant) => Count = () => {
  throw new Error('MonotonicInstant is not initialized')
}
let isOfSystem: (instant: MonotonicInstant) => boolean = () => {
  throw new Error('MonotonicInstant is not initialized')
}
let untilReading: (target: MonotonicInstant, now: number) => Count = () => {
  throw new Error('MonotonicInstant is not initialized')
}

/**
 * A point on the external timeline, held exactly as signed nanoseconds since
 * the Unix epoch. Wall-clock instants are immutable and compare by value.
 *
 * A clock correction can move the wall-clock timeline in either direction, so
 * measure elapsed time with {@link MonotonicInstant} instead.
 */
export class WallClockInstant {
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
    return new WallClockInstant(WALL_CONSTRUCT, wallNanoseconds(epochNanoseconds))
  }

  /** Reads the exact signed nanoseconds since the Unix epoch. */
  get epochNanoseconds(): bigint {
    return this.#epochNanoseconds
  }

  /** Converts a native Temporal.Instant without rounding. */
  static fromTemporal(this: void, value: TemporalInstant): WallClockInstant {
    const temporal = requireTemporal()
    // Read the native getter directly to check the brand and ignore shadowing properties.
    let epochNanoseconds: bigint
    try {
      epochNanoseconds = Reflect.get(temporal.Instant.prototype, 'epochNanoseconds', value)
    } catch {
      throw new TypeError(`Expected a Temporal.Instant, received ${describeType(value)}`)
    }
    return WallClockInstant.fromEpochNanoseconds(epochNanoseconds)
  }

  /** Converts to a native Temporal.Instant when available. */
  toTemporal(this: TemporalReceiver<WallClockInstant, TemporalInstant>): TemporalInstant {
    const temporal = requireTemporal()
    const epochNanoseconds = this.#epochNanoseconds
    if (
      epochNanoseconds < -MAX_TEMPORAL_INSTANT_NANOSECONDS ||
      epochNanoseconds > MAX_TEMPORAL_INSTANT_NANOSECONDS
    ) {
      throw new RangeError('Wall-clock instant is out of range for Temporal.Instant')
    }
    return temporal.Instant.fromEpochNanoseconds(epochNanoseconds)
  }

  /** Orders two wall-clock instants: -1, 0 or 1. Usable as a sort comparator. */
  static compare(this: void, left: WallClockInstant, right: WallClockInstant): -1 | 0 | 1 {
    return compareCounts(
      WallClockInstant.#nanosecondsOf(left),
      WallClockInstant.#nanosecondsOf(right),
    )
  }

  static #nanosecondsOf(value: unknown): bigint {
    if (typeof value !== 'object' || value === null || !(#epochNanoseconds in value)) {
      throw new TypeError(`Expected a WallClockInstant, received ${describeType(value)}`)
    }
    return value.#epochNanoseconds
  }

  /** Whether both wall-clock instants name the same point in time. */
  equals(other: WallClockInstant): boolean {
    return this.#epochNanoseconds === WallClockInstant.#nanosecondsOf(other)
  }

  /** The wall-clock instant this Duration later. */
  add(duration: Duration): WallClockInstant {
    return new WallClockInstant(
      WALL_CONSTRUCT,
      this.#epochNanoseconds + durationNanoseconds(duration),
    )
  }

  /** The wall-clock instant this Duration earlier. */
  subtract(duration: Duration): WallClockInstant {
    return new WallClockInstant(
      WALL_CONSTRUCT,
      this.#epochNanoseconds - durationNanoseconds(duration),
    )
  }

  /** The Duration elapsed from `earlier` to this instant. Throws a RangeError if `earlier` is later. */
  since(earlier: WallClockInstant): Duration {
    return elapsedDuration(
      toCount(this.#epochNanoseconds - WallClockInstant.#nanosecondsOf(earlier)),
      'Wall-clock instant difference is negative; the other instant is later',
    )
  }

  /** The Duration until `later`. Throws a RangeError if `later` is earlier. */
  until(later: WallClockInstant): Duration {
    return elapsedDuration(
      toCount(WallClockInstant.#nanosecondsOf(later) - this.#epochNanoseconds),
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

Object.freeze(WallClockInstant.prototype)
Object.freeze(WallClockInstant)

/**
 * A point on one clock's nondecreasing timeline, held exactly as whole
 * nanoseconds from that clock's origin. Monotonic instants are immutable and
 * can only be compared or measured with instants from the same timeline.
 */
export class MonotonicInstant {
  readonly #count: Count
  readonly #timeline: object

  private constructor(
    token: typeof MONOTONIC_CONSTRUCT,
    parts: { timeline: object; count: Count },
  ) {
    if (token !== MONOTONIC_CONSTRUCT) {
      throw new TypeError('Construct a MonotonicInstant with a MonotonicTimeline')
    }
    this.#count = parts.count
    this.#timeline = parts.timeline
    Object.freeze(this)
  }

  static {
    constructMonotonicInstant = (timeline: object, count: Count): MonotonicInstant =>
      new MonotonicInstant(MONOTONIC_CONSTRUCT, { timeline, count })
    untilInstant = (target: MonotonicInstant, now: MonotonicInstant): Count => {
      const count = MonotonicInstant.#require(now).#count
      assertSameTimeline(target.#timeline, now.#timeline)
      return difference(target.#count, count)
    }
    isOfSystem = (instant: MonotonicInstant): boolean => instant.#timeline === systemTimeline
    untilReading = (target: MonotonicInstant, now: number): Count => {
      assertSameTimeline(target.#timeline, systemTimeline)
      return difference(target.#count, now)
    }
  }

  /** Reads the exact nanoseconds from the timeline's origin. */
  get nanoseconds(): bigint {
    return BigInt(this.#count)
  }

  /** Orders two instants on the same timeline: -1, 0 or 1. Usable as a sort comparator. */
  static compare(this: void, left: MonotonicInstant, right: MonotonicInstant): -1 | 0 | 1 {
    const leftCount = MonotonicInstant.#require(left).#count
    const rightCount = MonotonicInstant.#require(right).#count
    assertSameTimeline(left.#timeline, right.#timeline)
    return compareCounts(leftCount, rightCount)
  }

  static #require(value: unknown): MonotonicInstant {
    if (typeof value !== 'object' || value === null || !(#count in value)) {
      throw new TypeError(`Expected a MonotonicInstant, received ${describeType(value)}`)
    }
    return value
  }

  /** Whether both instants name the same point on the same timeline. */
  equals(other: MonotonicInstant): boolean {
    const count = MonotonicInstant.#require(other).#count
    assertSameTimeline(this.#timeline, other.#timeline)
    return this.#count === count
  }

  /** The instant this Duration later on the same timeline. */
  add(duration: Duration): MonotonicInstant {
    return new MonotonicInstant(MONOTONIC_CONSTRUCT, {
      timeline: this.#timeline,
      count: sum(this.#count, countOf(duration)),
    })
  }

  /** The instant this Duration earlier on the same timeline. Throws a RangeError before the origin. */
  subtract(duration: Duration): MonotonicInstant {
    const count = difference(this.#count, countOf(duration))
    if (count < 0) {
      throw new RangeError('Monotonic instant subtraction underflowed the timeline origin')
    }
    return new MonotonicInstant(MONOTONIC_CONSTRUCT, {
      timeline: this.#timeline,
      count,
    })
  }

  /** The Duration elapsed from `earlier` to this instant on the same timeline. */
  since(earlier: MonotonicInstant): Duration {
    const count = MonotonicInstant.#require(earlier).#count
    assertSameTimeline(this.#timeline, earlier.#timeline)
    return elapsedDuration(
      difference(this.#count, count),
      'Monotonic instant difference is negative; the other instant is later',
    )
  }

  /** The Duration until `later` on the same timeline. */
  until(later: MonotonicInstant): Duration {
    const count = MonotonicInstant.#require(later).#count
    assertSameTimeline(this.#timeline, later.#timeline)
    return elapsedDuration(
      difference(count, this.#count),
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
      return constructMonotonicInstant(timeline, toCount(monotonicNanoseconds(nanoseconds)))
    },
  })
}

/** How to read a monotonic clock as a count, which costs no allocation. */
interface CountReader {
  /** The method that a clock must have, so that a copy with another method is not mistaken for it. */
  readonly monotonicNow: () => MonotonicInstant
  readonly read: () => number
}

// Registered by the system clock, so that importing instants needs nothing from the host.
let systemReader: CountReader | undefined

export function registerSystemReader(reader: CountReader): void {
  systemReader = reader
}

/** Whether the instant and the clock are both on the host's timeline, found without a reading. */
export function areOfSystem(
  instant: MonotonicInstant,
  clock: { readonly monotonicNow: () => MonotonicInstant },
): boolean {
  return clock.monotonicNow === systemReader?.monotonicNow && isOfSystem(instant)
}

/** The time from a clock's present until `target`, which is negative once it has passed. */
export function countUntil(
  target: MonotonicInstant,
  clock: { readonly monotonicNow: () => MonotonicInstant },
): Count {
  return systemReader !== undefined && clock.monotonicNow === systemReader.monotonicNow
    ? untilReading(target, systemReader.read())
    : untilInstant(target, clock.monotonicNow())
}

const systemTimeline = Object.freeze({})

/** Creates an instant on the one timeline of the host's clock from a whole, non-negative reading. */
export function systemInstant(nanoseconds: Count): MonotonicInstant {
  const count =
    typeof nanoseconds === 'bigint' || Number.isSafeInteger(nanoseconds)
      ? nanoseconds
      : BigInt(nanoseconds)
  return constructMonotonicInstant(systemTimeline, count)
}

function wallNanoseconds(value: unknown): bigint {
  if (typeof value !== 'bigint') {
    throw new TypeError(`Expected epoch nanoseconds as a bigint, received ${describeType(value)}`)
  }
  return value
}

function monotonicNanoseconds(value: unknown): bigint {
  if (typeof value !== 'bigint') {
    throw new TypeError(
      `Expected monotonic nanoseconds as a bigint, received ${describeType(value)}`,
    )
  }
  if (value < 0n) {
    throw new RangeError(`Monotonic instant must not be negative, received ${value}`)
  }
  return value
}

function durationNanoseconds(value: Duration): bigint {
  if (!(value instanceof Duration)) {
    throw new TypeError(`Expected a Duration, received ${describeType(value)}`)
  }
  return value.nanoseconds
}

function compareCounts(left: Count, right: Count): -1 | 0 | 1 {
  if (left < right) return -1
  if (left > right) return 1
  return 0
}

function elapsedDuration(count: Count, negativeMessage: string): Duration {
  if (count < 0) {
    throw new RangeError(negativeMessage)
  }
  return durationOf(count)
}

function assertSameTimeline(left: object, right: object): void {
  if (left !== right) {
    throw new RangeError('Cannot compare or measure monotonic instants from different timelines')
  }
}
