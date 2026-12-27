import { Duration } from './duration.js'
import { MonotonicInstant, WallClockInstant, type Clock } from './instants.js'

const CONSTRUCT = Symbol('Deadline.construct')

type MonotonicClock = Pick<Clock, 'monotonicNow'>

interface FiniteDeadline {
  readonly clock: MonotonicClock
  readonly target: MonotonicInstant
}

/**
 * A passive execution budget anchored to one clock's monotonic timeline.
 * Deadline values are immutable, own no timers and observe expiry only when
 * their remaining time is inspected.
 */
export class Deadline {
  readonly #finite: FiniteDeadline | undefined

  /** An unlimited budget that never expires. */
  static readonly never: Deadline = new Deadline(CONSTRUCT, undefined)

  private constructor(token: typeof CONSTRUCT, finite: FiniteDeadline | undefined) {
    if (token !== CONSTRUCT) {
      throw new TypeError(
        'Construct a Deadline with Deadline.after(), Deadline.from() or Deadline.at()',
      )
    }
    this.#finite = finite
    Object.freeze(this)
  }

  /** Creates a deadline `duration` from the clock's current monotonic reading. */
  static after(duration: Duration, clock: MonotonicClock): Deadline {
    return new Deadline(CONSTRUCT, { clock, target: clock.monotonicNow().add(duration) })
  }

  /**
   * Creates a deadline `budget` after `start`, a reading the clock gave earlier.
   * Creating it again later gives the same limit, so the budget never renews.
   *
   * @throws {RangeError} if `start` is on another monotonic timeline than the clock.
   */
  static from({
    start,
    budget,
    clock,
  }: {
    readonly start: MonotonicInstant
    readonly budget: Duration
    readonly clock: MonotonicClock
  }): Deadline {
    const deadline = new Deadline(CONSTRUCT, { clock, target: start.add(budget) })
    if (!deadline.isAnchoredTo(clock)) {
      throw new RangeError('Deadline must start on the same monotonic timeline as its clock')
    }
    return deadline
  }

  /**
   * Anchors an absolute wall-clock target to the clock's monotonic timeline.
   * The conversion happens once, so later wall-clock corrections cannot change
   * the execution budget. A target at or before the present is already expired.
   */
  static at(target: WallClockInstant, clock: Clock): Deadline {
    const wallNow = clock.wallNow()
    const budget =
      WallClockInstant.compare(target, wallNow) <= 0 ? Duration.zero : wallNow.until(target)
    return new Deadline(CONSTRUCT, { clock, target: clock.monotonicNow().add(budget) })
  }

  /**
   * Constrains child work to the earlier of this deadline and `child`.
   * Unlimited deadlines are the identity. Finite deadlines must be anchored to
   * the same monotonic timeline.
   */
  constrain(child: Deadline): Deadline {
    const parent = this.#finite
    const other = child.#finite
    if (parent === undefined) return child
    if (other === undefined) return this
    return MonotonicInstant.compare(parent.target, other.target) <= 0 ? this : child
  }

  /** Whether this deadline has no time limit. */
  get isUnlimited(): boolean {
    return this.#finite === undefined
  }

  /**
   * Whether this deadline is anchored to the same monotonic timeline as
   * `clock`. Unlimited deadlines have no timeline and accept any clock.
   */
  isAnchoredTo(clock: MonotonicClock): boolean {
    const finite = this.#finite
    if (finite === undefined) return true
    const now = clock.monotonicNow()
    try {
      MonotonicInstant.compare(finite.target, now)
      return true
    } catch (error) {
      if (error instanceof RangeError) return false
      throw error
    }
  }

  /**
   * The time left on this deadline, clamped to zero at and beyond expiry.
   * An unlimited deadline returns undefined.
   */
  remaining(): Duration | undefined {
    const finite = this.#finite
    if (finite === undefined) return undefined
    const now = finite.clock.monotonicNow()
    if (MonotonicInstant.compare(now, finite.target) >= 0) return Duration.zero
    return now.until(finite.target)
  }
}

Object.freeze(Deadline.prototype)
Object.freeze(Deadline)
