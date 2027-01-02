import type { WaitOptions } from '@resiliencejs/sync'
import type { WaitLimit } from '@resiliencejs/sync/internal'
import { Deadline, Duration, type DurationInput } from '@resiliencejs/time'
import { WaitExpiredError } from './errors.js'
import { durationFrom, timerFor, type SuppliedTime, type SuppliedTimer } from './supplied-time.js'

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

/** How an expired `maxWait` ends a call, by returning its result or throwing the reason. */
type Expiry<T> = () => T

/** The `maxWait` of one call. */
class MaxWait<T> implements WaitLimit<T> {
  readonly deadline: Deadline
  readonly time: SuppliedTimer
  readonly #expiry: Expiry<T>
  /** Whether it is what ended the wait. */
  expired = false

  constructor(
    deadline: Deadline,
    rest: { readonly time: SuppliedTimer; readonly expiry: Expiry<T> },
  ) {
    this.deadline = deadline
    this.time = rest.time
    this.#expiry = rest.expiry
  }

  expire(): T {
    this.expired = true
    const expiry = this.#expiry
    return expiry()
  }
}

/** What a wait follows, with `maxWait` resolved. */
export interface FollowedOptions<T = never> extends WaitOptions {
  readonly limit?: MaxWait<T> | undefined
}

/** Stands for the options of a call that must not wait. */
export const NO_WAIT = 'no-wait'

/** Starts the `maxWait` of each call on one queue or gate. */
export class MaxWaits<T = never> {
  readonly #time: SuppliedTime | undefined
  readonly #expiry: Expiry<T>

  constructor(time: SuppliedTime | undefined, expiry: Expiry<T>) {
    this.#time = time
    this.#expiry = expiry
  }

  /**
   * Starts the `maxWait` of a call, if it has one.
   *
   * @throws {TypeError | RangeError} if `maxWait` is invalid or the time source cannot start timers.
   * @throws whatever the clock throws.
   */
  start(
    options: (WaitOptions & { readonly maxWait?: DurationInput | undefined }) | undefined,
  ): FollowedOptions<T> | typeof NO_WAIT | undefined {
    if (options?.maxWait === undefined) return options
    const { signal, scope, maxWait } = options
    const duration = durationFrom(maxWait, 'maxWait')
    if (duration.equals(Duration.zero)) return NO_WAIT
    const time = timerFor('maxWait', this.#time)
    const limit = new MaxWait(Deadline.after(duration, time), { time, expiry: this.#expiry })
    return { signal, scope, limit }
  }
}

export function rejectExpired(): never {
  throw new WaitExpiredError()
}
