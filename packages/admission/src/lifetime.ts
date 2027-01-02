import { Duration, MonotonicInstant, type DurationInput } from '@resiliencejs/time'
import type { QueueWaitOptions } from './max-wait.js'
import { durationFrom } from './supplied-time.js'

/** How long the queue may hold a value. The earlier of both limits applies. */
export interface ItemLimits {
  /** Counted from when the queue accepts the value, not while its producer waits for space. */
  readonly lifetime?: DurationInput | undefined
  /** An instant of the queue's `time`. */
  readonly deadline?: MonotonicInstant | undefined
}

export interface TryEnqueueOptions {
  /**
   * When the value expires. The queue then passes it to `onDiscard` with the reason `expired`
   * instead of delivering it. Invalid for a queue that holds no values.
   */
  readonly item?: ItemLimits | undefined
}

export interface EnqueueOptions extends QueueWaitOptions, TryEnqueueOptions {}

/** The limits of one value, resolved and with at least one of them set. */
export class Lifetime {
  readonly #duration: Duration | undefined
  readonly deadline: MonotonicInstant | undefined

  constructor(duration: Duration | undefined, deadline: MonotonicInstant | undefined) {
    this.#duration = duration
    this.deadline = deadline
  }

  /** Whether the value would expire as soon as it is accepted, whatever the time. */
  get isZero(): boolean {
    return this.#duration?.equals(Duration.zero) === true
  }

  /** When a value that the queue accepts now expires. */
  endFrom(now: MonotonicInstant): MonotonicInstant {
    const { deadline } = this
    if (this.#duration === undefined) return deadline ?? now
    const end = now.add(this.#duration)
    return deadline === undefined || MonotonicInstant.compare(end, deadline) <= 0 ? end : deadline
  }
}

/** @throws {TypeError | RangeError} if a limit is invalid. */
export function lifetimeOf(options: TryEnqueueOptions | undefined): Lifetime | undefined {
  const limits = options?.item
  if (limits === undefined) return undefined
  const { lifetime, deadline } = limits
  if (deadline !== undefined && !(deadline instanceof MonotonicInstant)) {
    throw new TypeError('Expected item.deadline to be a MonotonicInstant')
  }
  if (lifetime !== undefined) return new Lifetime(durationFrom(lifetime, 'item.lifetime'), deadline)
  return deadline && new Lifetime(undefined, deadline)
}
