import type { DisposalHook } from '@resiliencejs/sync/internal'
import type { QueueSnapshot } from './events.js'
import { Exchange } from './exchange.js'
import { Intake } from './intake.js'
import type { EnqueueOptions, TryEnqueueOptions } from './lifetime.js'
import type { QueueWaitOptions, ReadinessOptions } from './max-wait.js'
import { checkCallbacks, type QueueOptions } from './options.js'
import { checkOrder } from './order.js'
import { Outlet } from './outlet.js'
import { canWait, strategyOf } from './overflow.js'
import type {
  AcceptedItem,
  DequeuedItem,
  DequeueResult,
  DiscardedItem,
  EnqueueResult,
} from './results.js'
import { DEQUEUE, type QueueIterator } from './waits.js'

/**
 * Hands values from producers to consumers, each to exactly one. Values leave in
 * the order they were enqueued, unless `order` chooses another, and consumers are
 * served in the order they arrived. A `capacity` bounds what the queue holds.
 * Producers then wait for space in the order they arrived, even if a later value
 * would fit sooner, unless `overflow` chooses another strategy.
 *
 * With a `capacity.count` of zero, the queue never owns a value. Producers hand
 * theirs straight to consumers, and either side waits for the other.
 *
 * Values can expire, and are then discarded. See {@link EnqueueOptions}.
 *
 * {@link close} lets consumers finish the buffered values. {@link dispose}
 * discards them, also at the end of a `using` block.
 */
// The static block installs the disposal hook even for consumers without its declarations.
/* oxlint-disable typescript/no-unsafe-declaration-merging */
// oxlint-disable-next-line no-unused-vars -- must match the class type parameter
export interface Queue<T> extends DisposalHook {}
export class Queue<T> {
  /* oxlint-enable typescript/no-unsafe-declaration-merging */
  static {
    this.prototype[Symbol.dispose] = function dispose(this: Queue<unknown>): void {
      this.dispose()
    }
  }

  readonly #exchange: Exchange<T>
  readonly #intake: Intake<T>
  readonly #outlet: Outlet<T>

  constructor(options: QueueOptions<T> = {}) {
    checkCallbacks(options)
    checkOrder(options)
    const strategy = strategyOf(options)
    this.#exchange = new Exchange(options, canWait(strategy))
    this.#intake = new Intake(this.#exchange, { weight: options.weight, strategy })
    this.#outlet = new Outlet(this.#exchange)
  }

  /** Whether the queue refuses new values. Those still buffered can be dequeued. */
  get closed(): boolean {
    return this.#exchange.closed
  }

  snapshot(): QueueSnapshot {
    return this.#exchange.diagnostics.snapshot()
  }

  /**
   * Permanently refuses new values, including those of waiting producers, who
   * keep them. Consumers still receive the buffered ones, and then pending and
   * future waits reject with a {@link ClosedError}. Repeated calls have no effect.
   */
  close(): void {
    this.#exchange.close()
  }

  /**
   * Closes the queue, ends every wait with a {@link ClosedError} and passes each
   * buffered value to `onDiscard`. Has no effect on a queue that is disposed, or
   * closed with nothing left to deliver.
   */
  dispose(): void {
    this.#exchange.dispose()
  }

  /**
   * Gives the value to the queue at once, which passes it to the longest
   * waiting consumer. A value overflows if it does not fit or earlier producers
   * still wait, and in a queue without a buffer unless a consumer waits. The
   * `overflow` strategy can then make room for it or report it as `discarded`.
   * Otherwise the result is `full`. The caller keeps the value then, and if this throws.
   *
   * A value whose `item` limits have run out already is `discarded` as well, whether or not it fits.
   *
   * @throws {ClosedError} if the queue is closed.
   * @throws whatever a custom overflow strategy throws, or an error if its action is invalid.
   * @throws whatever `order` or its clock throws, or an error if either returns something invalid.
   * @throws the error of an `order.schedule` that failed earlier, see {@link QueueSnapshot.failed}.
   * @throws {RangeError} if the value weighs more than the queue can ever hold.
   * @throws {TypeError | RangeError} if a limit is invalid, and whatever the time source throws for one.
   */
  tryEnqueue(value: T, options?: TryEnqueueOptions): EnqueueResult {
    return this.#intake.tryEnqueue(value, options)
  }

  /**
   * Gives the value to the queue once it fits and this caller's turn comes. If
   * the queue has no buffer, that is when a consumer takes the value.
   * The caller keeps the value if this rejects:
   *
   * - with the original reason if the wait is interrupted first, or was before it started
   * - with a {@link WaitExpiredError} if `maxWait` passes first, or is zero and the value would have to wait
   * - with a {@link ClosedError} if the queue is closed first
   * - with a {@link QueueFullError} if the overflow strategy rejects the value
   * - with the error of a custom overflow strategy that throws or returns an invalid action
   * - with the error of an `order` function or its clock that throws or returns something invalid, even after a wait
   * - with a {@link WaiterLimitError} if too many producers already wait
   * - with a `RangeError` if the value weighs more than the queue can ever hold
   * - with an error if a limit is invalid or the time source fails for one
   *
   * If it fulfills as `discarded`, the overflow strategy passed the value to
   * `onDiscard`, or its `item` limits had run out before the queue could accept it. The queue, or the consumer that took it, owns the value once the
   * promise fulfills, even if an interruption follows before the caller resumes.
   */
  enqueue(value: T, options?: EnqueueOptions): Promise<AcceptedItem | DiscardedItem> {
    return this.#intake.enqueue(value, options)
  }

  /**
   * Fulfills once there is space for a value of this `weight` and the `watermarks` do not pause
   * intake, which is at once if both hold now. An `overflow` strategy that would make space does
   * not count. Without a buffer, a waiting consumer is the space. Reserves nothing: another
   * producer can take the space before the caller resumes, so the enqueue that follows can still
   * overflow.
   *
   * Everyone whose value would fit is told at the same time. The wait takes no place among the
   * waiting producers, who come first. Rejects:
   *
   * - with the original reason if the wait is interrupted first, or was before it started
   * - with a {@link WaitExpiredError} if `maxWait` passes first, or is zero and the queue is not ready
   * - with a {@link ClosedError} once the queue is closed
   * - with a `RangeError` if a value of this weight could never fit
   * - with the error of an `order.schedule` that failed, see {@link QueueSnapshot.failed}
   * - with an error if an option is invalid or the time source fails
   */
  whenReady(options?: ReadinessOptions): Promise<void> {
    return this.#intake.whenReady(options)
  }

  /**
   * Takes the next value at once, or that of the longest waiting producer if
   * the queue has no buffer. Reports `empty` if there is none or earlier
   * consumers still wait, and `closed` once the queue is closed and has none left. Also
   * reports `empty` if `order.schedule` selects none.
   *
   * @throws whatever `order.schedule` or its clock throws, or an error if its decision is invalid. Also
   * what `time` throws when asked whether a value has expired.
   */
  tryDequeue(): DequeueResult<T> {
    return this.#outlet.tryDequeue()
  }

  /**
   * Fulfills with the next value once this caller's turn comes. Rejects with
   * the original reason if the wait is interrupted first, or was before it
   * started, and the value stays available to other consumers. Rejects with a
   * {@link WaitExpiredError} if `maxWait` passes first, or is zero and there is no value now. Rejects with a
   * {@link ClosedError} once the queue is closed and has no values left, and
   * with a {@link WaiterLimitError} if too many consumers already wait. If `order.schedule`
   * or its clock fails, or `time` when asked whether a value has expired, rejects with that error.
   * An invalid `maxWait` rejects as well.
   *
   * The caller owns the value once the promise fulfills, even if an
   * interruption follows before it resumes.
   */
  dequeue(options?: QueueWaitOptions): Promise<DequeuedItem<T>> {
    return this.#outlet.receive<DequeuedItem<T>>(options, DEQUEUE)
  }

  /** Iterates like {@link items} without options. */
  [Symbol.asyncIterator](): QueueIterator<T> {
    return this.items()
  }

  /**
   * Dequeues a value for each turn of a `for await` loop, which ends once the
   * queue is closed and has no values left. The loop throws the original reason
   * if a wait is interrupted, and a {@link ClosedError} if the queue is disposed
   * before it was closed and had delivered every value.
   *
   * A `maxWait` bounds each turn. The loop throws a {@link WaitExpiredError} if one takes longer.
   *
   * Leaving the loop does not affect the queue or its other consumers. The loop
   * owns the value of the turn it leaves.
   */
  items(options?: QueueWaitOptions): QueueIterator<T> {
    return this.#outlet.items(options)
  }
}
