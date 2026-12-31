import type { WaitOptions } from '@resiliencejs/sync'
import { interruptionOf } from '@resiliencejs/sync/internal'
import type { QueueCapacity } from './bounds.js'
import type { Delivery } from './delivery.js'
import type { Discards } from './discards.js'
import type { Item, ItemBuffer } from './item-buffer.js'
import { ACCEPTED, DISCARDED, FULL, type EnqueueResult } from './results.js'
import { closedError, type Weighed } from './waits.js'

/** A value and what it counts towards `capacity.weight`. */
export interface QueueEntry<T> {
  readonly value: T
  readonly weight: number
}

/** What a custom strategy decides about. Read it before the strategy returns. */
export interface QueueOverflow<T> {
  /** The value that would have to wait. Its producer still owns it. */
  readonly incoming: QueueEntry<T>
  /** What the queue holds, oldest first. */
  readonly buffered: readonly QueueEntry<T>[]
}

/** What to do with the incoming value. */
export type OverflowAction<T> =
  /** Let its producer wait. `tryEnqueue()` returns `full` instead. */
  | { readonly kind: 'wait' }
  /** Leave the value with its producer. */
  | { readonly kind: 'reject' }
  /** Take the value and pass it to `onDiscard`. */
  | { readonly kind: 'discard' }
  /**
   * Replace these entries of `buffered` with the value and pass theirs to
   * `onDiscard`. There must be at least one, and enough to make room.
   */
  | { readonly kind: 'evict'; readonly entries: readonly QueueEntry<T>[] }

/**
 * What a full queue does with a value that would have to wait:
 *
 * - `wait` lets its producer wait
 * - `reject` leaves the value with its producer
 * - `discard-incoming` passes the value to `onDiscard`
 * - `evict-oldest` passes as many of the oldest values to `onDiscard` as it takes to make room
 *
 * A function decides for each value. It has to return synchronously and cannot
 * change the queue. If it throws, or its action is invalid, the enqueue fails
 * with that error and the queue stays as it was.
 */
export type OverflowStrategy<T> =
  | 'wait'
  | 'reject'
  | 'discard-incoming'
  | 'evict-oldest'
  | ((overflow: QueueOverflow<T>) => OverflowAction<T>)

/** @throws {TypeError} if the strategy is unknown or can never take effect. */
export function strategyOf<T>(options: {
  readonly capacity?: QueueCapacity | undefined
  readonly overflow?: OverflowStrategy<T> | undefined
}): OverflowStrategy<T> {
  const { capacity, overflow } = options
  if (overflow === undefined) return 'wait'
  if (capacity === undefined) throw new TypeError('overflow has no effect without a capacity')
  if (typeof overflow === 'function') return overflow
  switch (overflow) {
    case 'evict-oldest':
      if (capacity.count !== 0) return overflow
      throw new TypeError('A queue that holds no values has none to evict')
    case 'wait':
    case 'reject':
    case 'discard-incoming':
      return overflow
    default:
      throw new TypeError('Expected overflow to be a function or the name of a strategy')
  }
}

/** Whether the strategy can make producers wait. */
export const canWait = <T>(strategy: OverflowStrategy<T>): boolean =>
  strategy === 'wait' || typeof strategy === 'function'

/** A buffered value as a custom strategy sees it. Only the queue can tell which item it stands for. */
class BufferedEntry<T> implements QueueEntry<T> {
  readonly value: T
  readonly weight: number
  readonly #item: Item<T>

  constructor(item: Item<T>) {
    this.value = item.value
    this.weight = item.weight
    this.#item = item
  }

  static #isOwn<T>(entry: QueueEntry<T>): entry is BufferedEntry<T> {
    return entry instanceof BufferedEntry
  }

  /** @throws {TypeError} if a strategy made the entry up. */
  static itemOf<T>(entry: QueueEntry<T>): Item<T> {
    if (BufferedEntry.#isOwn(entry)) return entry.#item
    throw new TypeError('Only entries of the buffered values can be evicted')
  }
}

/** Lists the buffered values only for strategies that look at them. */
class OverflowView<T> implements QueueOverflow<T> {
  readonly incoming: QueueEntry<T>
  readonly #buffer: ItemBuffer<T>
  #buffered: readonly QueueEntry<T>[] | undefined

  constructor(incoming: QueueEntry<T>, buffer: ItemBuffer<T>) {
    this.incoming = incoming
    this.#buffer = buffer
  }

  get buffered(): readonly QueueEntry<T>[] {
    this.#buffered ??= this.#buffer.toArray().map((item) => new BufferedEntry(item))
    return this.#buffered
  }
}

/** A valid action, with the items to evict in place of their entries. */
type Decision<T> = Exclude<OverflowStrategy<T>, (overflow: never) => unknown> | ReadonlySet<Item<T>>

/** @throws {TypeError} if the action has the wrong shape. */
function decisionOf<T>(action: OverflowAction<T>): Decision<T> {
  switch (action.kind) {
    case 'wait':
    case 'reject':
      return action.kind
    case 'discard':
      return 'discard-incoming'
    case 'evict': {
      const items = Array.from(action.entries, (entry) => BufferedEntry.itemOf(entry))
      const nominated = new Set(items)
      if (nominated.size === 0) throw new TypeError('An eviction needs at least one entry')
      if (nominated.size === items.length) return nominated
      throw new TypeError('An entry can be evicted only once')
    }
    default:
      throw new TypeError('Expected the overflow strategy to return an action')
  }
}

interface OverflowParts<T> {
  readonly buffer: ItemBuffer<T>
  readonly discards: Discards<T>
  readonly delivery: Delivery
  readonly isClosed: () => boolean
}

/** Applies the strategy of one queue. Its queue publishes the change, runs the delivery and handles discards. */
export class Overflow<T> {
  readonly #strategy: OverflowStrategy<T>
  readonly #parts: OverflowParts<T>
  #deciding = false

  constructor(strategy: OverflowStrategy<T>, parts: OverflowParts<T>) {
    this.#strategy = strategy
    this.#parts = parts
  }

  /** @throws {Error} if a custom strategy is deciding, which relies on a queue that stands still. */
  refuseReentry(): void {
    if (this.#deciding) {
      throw new Error('The queue cannot be used while its overflow strategy decides')
    }
  }

  /**
   * Refuses, discards or accepts a value that would have to wait. Returns
   * undefined if it has to. If this throws, nothing changed.
   */
  apply(offer: Weighed<T>, options: WaitOptions | undefined): EnqueueResult | undefined {
    const strategy = this.#strategy
    const decision = typeof strategy === 'function' ? this.#consult(strategy, offer) : strategy
    if (typeof strategy === 'function') {
      // This can run listeners that use the queue, so the decision is only validated afterwards.
      const interruption = interruptionOf(options)
      if (interruption !== undefined) throw interruption.reason
      if (this.#parts.isClosed()) throw closedError()
    }
    switch (decision) {
      case 'wait':
        return undefined
      case 'reject':
        return FULL
      case 'discard-incoming':
        this.#parts.discards.add(offer.value, 'overflow')
        return DISCARDED
      case 'evict-oldest':
        this.#evictOldest(offer.weight)
        break
      default:
        for (const item of this.#parts.buffer.victims(decision, offer.weight)) this.#evict(item)
    }
    this.#parts.buffer.push(offer.value, offer.weight)
    return ACCEPTED
  }

  #consult(
    strategy: (overflow: QueueOverflow<T>) => OverflowAction<T>,
    offer: Weighed<T>,
  ): Decision<T> {
    const { buffer, delivery } = this.#parts
    this.#deciding = true
    try {
      // Reading the action can run application code too.
      return delivery.hold(() => decisionOf(strategy(new OverflowView(offer, buffer))))
    } finally {
      this.#deciding = false
    }
  }

  #evictOldest(weight: number): void {
    const { buffer } = this.#parts
    for (let item = buffer.first; item !== undefined && !buffer.fits(weight); item = buffer.first) {
      this.#evict(item)
    }
  }

  #evict(item: Item<T>): void {
    this.#parts.buffer.delete(item)
    this.#parts.discards.add(item.value, 'overflow')
  }
}
