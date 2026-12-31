import type { DurationInput } from '@resiliencejs/time'
import type { QueueCapacity } from './bounds.js'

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
 * Which value leaves next. Those that rank the same leave in the order they arrived.
 *
 * The functions run when the queue is about to accept a value, never when one leaves. They
 * have to answer synchronously and cannot enqueue, dequeue, close or dispose. If
 * one throws or returns something invalid, that enqueue fails and the queue stays
 * as it was.
 */
export type QueueOrder<T> =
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
  })) {
    if (callback !== undefined && typeof callback !== 'function') {
      throw new TypeError(`Expected order.${name} to be a function`)
    }
  }
  if (order.priority === undefined && order.compare === undefined) {
    throw new TypeError('Expected order to have a priority or compare function')
  }
  // Untyped callers can set both.
  const { compare, ageByOneEvery }: { compare?: unknown; ageByOneEvery?: unknown } = order
  if (compare !== undefined && ageByOneEvery !== undefined) {
    throw new TypeError('order.ageByOneEvery has no effect with order.compare')
  }
  if (capacity?.count === 0) {
    throw new TypeError('order has no effect on a queue that holds no values')
  }
}
