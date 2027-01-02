import type { WaitOptions } from '@resiliencejs/sync'
import type { WaitLimit } from '@resiliencejs/sync/internal'
import { Deadline, Duration, type DurationInput } from '@resiliencejs/time'
import { WaitExpiredError } from './errors.js'
import { durationFrom, timerFor, type QueueTime, type QueueTimer } from './queue-time.js'

/** What can end a wait on a queue before it succeeds. The earliest applies. */
export interface QueueWaitOptions extends WaitOptions {
  /**
   * The longest to wait, counted from the call by the `time` of the queue. The wait then rejects
   * with a {@link WaitExpiredError}. Zero lets the call succeed only at once. Interruptions, such
   * as the deadline of the `scope`, come first if they are as early.
   */
  readonly maxWait?: DurationInput | undefined
}

/** What a producer waits for, and what can end that wait. */
export interface ReadinessOptions extends QueueWaitOptions {
  /**
   * What the next value will weigh, from 1, which is the default, to `capacity.weight`. Invalid for
   * a queue without a `weight` function.
   */
  readonly weight?: number | undefined
}

/** The `maxWait` of one call. */
class MaxWait implements WaitLimit {
  readonly deadline: Deadline
  readonly time: QueueTimer
  /** Whether it is what ended the wait. */
  expired = false

  constructor(duration: Duration, time: QueueTimer) {
    this.deadline = Deadline.after(duration, time)
    this.time = time
  }

  expire(): WaitExpiredError {
    this.expired = true
    return new WaitExpiredError()
  }
}

/** What a wait follows, with `maxWait` resolved. */
export interface FollowedOptions extends WaitOptions {
  readonly limit?: MaxWait | undefined
}

/** Stands for the options of a call that must not wait. */
export const NO_WAIT = 'no-wait'

/**
 * Starts the `maxWait` of a call, if it has one.
 *
 * @throws {TypeError | RangeError} if `maxWait` is invalid or the time source cannot start timers.
 * @throws whatever the clock throws.
 */
export function followedBy(
  options: QueueWaitOptions | undefined,
  time: QueueTime | undefined,
): FollowedOptions | typeof NO_WAIT | undefined {
  if (options?.maxWait === undefined) return options
  const { signal, scope, maxWait } = options
  const duration = durationFrom(maxWait, 'maxWait')
  if (duration.equals(Duration.zero)) return NO_WAIT
  return { signal, scope, limit: new MaxWait(duration, timerFor('maxWait', time)) }
}
