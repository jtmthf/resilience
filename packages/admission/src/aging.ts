import { Duration, type Clock, type DurationInput } from '@resiliencejs/time'
import { systemMonotonicNanoseconds } from '@resiliencejs/time/internal'

/** Returns how many nanoseconds a clock has advanced. */
function stopwatchOf(clock: Pick<Clock, 'monotonicNow'> | undefined): () => number {
  // The count of the host's clock costs no allocation, and only differences matter.
  if (clock === undefined) return systemMonotonicNanoseconds
  const start = clock.monotonicNow()
  return () => Number(clock.monotonicNow().since(start).nanoseconds)
}

/** @throws {TypeError | RangeError} if the interval is not a duration or is zero. */
function intervalOf(input: DurationInput): number {
  const interval = typeof input === 'string' ? Duration.parse(input) : input
  if (!(interval instanceof Duration)) {
    throw new TypeError('Expected order.ageByOneEvery to be a Duration or string')
  }
  const nanoseconds = Number(interval.nanoseconds)
  if (nanoseconds === 0) throw new RangeError('order.ageByOneEvery must be longer than zero')
  return nanoseconds
}

/**
 * Raises priorities by one for each interval that a value waits. All of them rise
 * at the same rate, so the difference between two values never changes while both
 * wait. Ranking a value once, by its priority less what values accepted earlier had
 * gained by then, gives the same order as computing every priority at the instant of
 * each selection.
 */
export class Aging {
  readonly #interval: number
  readonly #elapsed: () => number

  constructor(interval: DurationInput, clock: Pick<Clock, 'monotonicNow'> | undefined) {
    this.#interval = intervalOf(interval)
    this.#elapsed = stopwatchOf(clock)
  }

  /**
   * Ranks a value accepted now. The unit is a nanosecond of waiting, which keeps
   * ties exact where fractions of a priority would round differently. Beyond the
   * safe integers, 104 days, a rank is rounded to 16 digits rather than paid for
   * with a bigint for each value.
   *
   * @throws {RangeError} if the priority is too large to convert.
   * @throws whatever the clock throws, or an error if it cannot be compared with its first reading.
   */
  rank(priority: number): number {
    const worth = Math.round(priority * this.#interval)
    if (Number.isFinite(worth)) return worth - this.#elapsed()
    throw new RangeError('Priority is too large for order.ageByOneEvery')
  }
}
