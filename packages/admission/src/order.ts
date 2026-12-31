import type { DurationInput } from '@resiliencejs/time'
import type { QueueCapacity } from './bounds.js'
import type { QueueScheduler } from './schedule.js'

/** What a queue knows about a value that it orders. Immutable. */
export interface ItemMetadata {
  /** Its place in the order in which the queue accepted values. Later ones have larger numbers. */
  readonly arrival: number
  readonly weight: number
  /** What the `priority` function returned, or zero. */
  readonly priority: number
}

/**
 * Orders two values as for `Array.prototype.sort`. A negative number lets `left`
 * leave first, a positive one `right`, and zero whichever arrived first.
 */
// oxlint-disable-next-line max-params -- comparators that need no metadata look like those of Array.prototype.sort
export type QueueComparator<T> = (
  left: T,
  right: T,
  leftMetadata: ItemMetadata,
  rightMetadata: ItemMetadata,
) => number

/** Returns a finite number, which can be negative. Undefined counts as zero. */
export type QueuePriority<T> = (value: T) => number | undefined

/**
 * Ranks values. Those that rank the same leave in the order they arrived.
 *
 * The functions run when the queue is about to accept a value, never when one leaves. They
 * have to answer synchronously and cannot enqueue, dequeue, close or dispose. If
 * one throws or returns something invalid, that enqueue fails and the queue stays
 * as it was.
 */
export type RankedOrder<T> =
  | {
      /**
       * Values with larger numbers leave first. Called once for each value that the queue
       * accepts, or considers and discards with the `evict-lowest` strategy.
       */
      readonly priority: QueuePriority<T>
      /**
       * Raises the priority of a value by one for each such duration that it has
       * been in the queue, continuously rather than in steps. Priorities are fixed by default.
       */
      readonly ageByOneEvery?: DurationInput | undefined
      readonly compare?: undefined
      readonly schedule?: undefined
    }
  | {
      /**
       * Decides alone which value leaves first. Its answers have to be consistent
       * for as long as the queue holds the values.
       */
      readonly compare: QueueComparator<T>
      /** Passed to `compare` as metadata. */
      readonly priority?: QueuePriority<T> | undefined
      /** Only priorities can age. A comparator ranks two values for good. */
      readonly ageByOneEvery?: undefined
      readonly schedule?: undefined
    }

/** Lets the application choose each value as a consumer is there to receive it. */
export interface ScheduledOrder<T> {
  /**
   * Selects the value that leaves next, waits for the queue to change or asks to decide
   * again later. Called only when a consumer could receive a value.
   *
   * It has to decide synchronously, by nothing but its argument, and cannot enqueue,
   * dequeue, close or dispose. If it throws or its decision is invalid, the call that
   * needed the decision fails and the queue stays as it was. If no call did, as after
   * a wake-up, every waiting call fails with that error and so do later ones. The queue
   * keeps its values until it is disposed. Interrupting an `enqueue()` that needs no
   * wait comes too late.
   */
  readonly schedule: QueueScheduler<T>
  /** The scheduler decides alone, or with `fairBy` alone among the values of one group. */
  readonly priority?: undefined
  readonly compare?: undefined
  readonly ageByOneEvery?: undefined
}

/** Shares what leaves the queue between groups of values, by weight. */
export interface FairGroups<T> {
  /**
   * Returns the group of a value, which can be anything that works as the key of a `Map`
   * except a promise.
   * The groups that have values in the queue take turns to deliver them, by weighted
   * deficit round robin. Called once for each value that the queue is about to accept.
   */
  readonly fairBy: (value: T) => unknown
  /**
   * The weight that each turn of the group is worth, a positive safe integer. A group
   * with a share of 2 delivers twice the weight of one with a share of 1 while both have
   * values. Called with the first value of a group that has no others in the queue, and
   * then valid until it has none again. Every group has a share of 1 by default.
   */
  readonly share?: ((value: T) => number | undefined) | undefined
}

/** Serves the values of each group in the order they arrived. */
export interface ArrivalOrder {
  readonly priority?: undefined
  readonly compare?: undefined
  readonly ageByOneEvery?: undefined
  readonly schedule?: undefined
}

/** Shares deliveries between groups. The other options choose among the values of one group. */
export type FairOrder<T> = FairGroups<T> & (ArrivalOrder | RankedOrder<T> | ScheduledOrder<T>)

/** Which value leaves next. */
export type QueueOrder<T> =
  | ((RankedOrder<T> | ScheduledOrder<T>) & {
      readonly fairBy?: undefined
      readonly share?: undefined
    })
  | FairOrder<T>

/** What ranks values. */
export type RankingOptions<T> = Pick<
  ArrivalOrder | RankedOrder<T>,
  'priority' | 'compare' | 'ageByOneEvery'
>

export const isFair = <T>(order: QueueOrder<T>): order is FairOrder<T> => order.fairBy !== undefined

/** @throws {TypeError} if the parts of the order are missing or exclude each other. */
function checkCombination({
  priority,
  compare,
  schedule,
  ageByOneEvery,
  fairBy,
  share,
  // Untyped callers can combine any of them.
}: Partial<Record<keyof QueueOrder<unknown>, unknown>>): void {
  if (share !== undefined && fairBy === undefined) {
    throw new TypeError('order.share has no effect without order.fairBy')
  }
  if (schedule !== undefined) {
    if ((priority ?? compare ?? ageByOneEvery) === undefined) return
    throw new TypeError('order.schedule excludes other ways to rank values')
  }
  if (priority === undefined && compare === undefined) {
    if (ageByOneEvery !== undefined) throw new TypeError('order.ageByOneEvery needs order.priority')
    if (fairBy !== undefined) return
    throw new TypeError('Expected order to have a priority, compare, schedule or fairBy function')
  }
  if (compare !== undefined && ageByOneEvery !== undefined) {
    throw new TypeError('order.ageByOneEvery has no effect with order.compare')
  }
}

/** @throws {TypeError} if the order is incomplete or can never take effect. */
export function checkOrder<T>(options: {
  readonly capacity?: QueueCapacity | undefined
  readonly order?: QueueOrder<T> | undefined
}): void {
  const { capacity, order } = options
  if (order === undefined) return
  for (const [name, callback] of Object.entries({
    priority: order.priority,
    compare: order.compare,
    schedule: order.schedule,
    fairBy: order.fairBy,
    share: order.share,
  })) {
    if (callback !== undefined && typeof callback !== 'function') {
      throw new TypeError(`Expected order.${name} to be a function`)
    }
  }
  checkCombination(order)
  if (capacity?.count === 0) {
    throw new TypeError('order has no effect on a queue that holds no values')
  }
}
