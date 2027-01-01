import type { WaitOptions } from '@resiliencejs/sync'
import { interruptionOf } from '@resiliencejs/sync/internal'
import type { QueueCapacity } from './bounds.js'
import type { DiscardReason, Discards } from './discards.js'
import type { Expirations } from './expirations.js'
import type { ItemBuffer } from './item-buffer.js'
import type { Item } from './item.js'
import type { QueueOrder } from './order.js'
import {
  ACCEPTED,
  DISCARDED,
  FULL,
  type AcceptedItem,
  type DiscardedItem,
  type EnqueueResult,
} from './results.js'
import type { Standstill } from './standstill.js'
import type { Offer } from './waits.js'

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
 * - `evict-lowest` does so with the lowest priorities, the newest first among equal ones. It
 *   discards the incoming value instead if that would take any whose priority is not lower.
 *   It requires `order.priority` without a comparator or groups.
 *
 * A function decides for each value. It has to return synchronously and cannot
 * enqueue, dequeue, close or dispose. If it throws, or its action is invalid, the enqueue fails
 * with that error and the queue stays as it was.
 */
export type OverflowStrategy<T> =
  | 'wait'
  | 'reject'
  | 'discard-incoming'
  | 'evict-oldest'
  | 'evict-lowest'
  | ((overflow: QueueOverflow<T>) => OverflowAction<T>)

/** @throws {TypeError} if the order gives no priorities that tell which of two values ranks lower. */
function checkComparable<T>(order: QueueOrder<T> | undefined): void {
  if (order?.fairBy !== undefined) {
    throw new TypeError('evict-lowest cannot compare the priorities of different groups')
  }
  if (order?.priority === undefined || order.compare !== undefined) {
    throw new TypeError('evict-lowest requires an order that uses only priorities')
  }
}

/** @throws {TypeError} if the strategy is unknown or can never take effect. */
export function strategyOf<T>(options: {
  readonly capacity?: QueueCapacity | undefined
  readonly order?: QueueOrder<T> | undefined
  readonly overflow?: OverflowStrategy<T> | undefined
}): OverflowStrategy<T> {
  const { capacity, order, overflow } = options
  if (overflow === undefined) return 'wait'
  if (capacity === undefined) throw new TypeError('overflow has no effect without a capacity')
  if (typeof overflow === 'function') return overflow
  switch (overflow) {
    case 'evict-oldest':
    case 'evict-lowest':
      if (capacity.count === 0)
        throw new TypeError('A queue that holds no values has none to evict')
      if (overflow === 'evict-lowest') checkComparable(order)
      return overflow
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

  constructor({ value, weight }: Offer<T>, buffer: ItemBuffer<T>) {
    // A copy, because the queue goes by the value and weight of the original.
    this.incoming = { value, weight }
    this.#buffer = buffer
  }

  get buffered(): readonly QueueEntry<T>[] {
    this.#buffered ??= this.#buffer.toArray().map((item) => new BufferedEntry(item))
    return this.#buffered
  }
}

/** A valid action, with the items to evict in place of their entries. */
type Decision<T> =
  | Exclude<OverflowAction<T>, { readonly kind: 'evict' }>
  | { readonly kind: 'evict'; readonly items: ReadonlySet<Item<T>> }

const WAIT = { kind: 'wait' } as const
const REJECT = { kind: 'reject' } as const
const DISCARD = { kind: 'discard' } as const

/** @throws {TypeError} if the action has the wrong shape. */
function decisionOf<T>(action: OverflowAction<T>): Decision<T> {
  switch (action.kind) {
    case 'wait':
      return WAIT
    case 'reject':
      return REJECT
    case 'discard':
      return DISCARD
    case 'evict': {
      const listed = Array.from(action.entries, (entry) => BufferedEntry.itemOf(entry))
      const items = new Set(listed)
      if (items.size === 0) throw new TypeError('An eviction needs at least one entry')
      if (items.size === listed.length) return { kind: 'evict', items }
      throw new TypeError('An entry can be evicted only once')
    }
    default:
      throw new TypeError('Expected the overflow strategy to return an action')
  }
}

interface OverflowParts<T> {
  readonly buffer: ItemBuffer<T>
  readonly discards: Discards<T>
  readonly expirations: Expirations<T>
  readonly standstill: Standstill
  /** Why the queue takes no more values. */
  readonly refusal: () => { readonly reason: unknown } | undefined
}

/** Applies the strategy of one queue. Its queue publishes the change, runs the delivery and handles discards. */
export class Overflow<T> {
  /** Whether values that overflow always stay with their producer, so that the queue never changes. */
  readonly passive: boolean
  readonly #strategy: OverflowStrategy<T>
  readonly #parts: OverflowParts<T>

  constructor(strategy: OverflowStrategy<T>, parts: OverflowParts<T>) {
    this.passive = strategy === 'wait' || strategy === 'reject'
    this.#strategy = strategy
    this.#parts = parts
  }

  /**
   * Refuses, discards or accepts a value that would have to wait. Returns
   * undefined if it has to. If this throws, nothing changed.
   */
  apply(offer: Offer<T>, options: WaitOptions | undefined): EnqueueResult | undefined {
    const strategy = this.#strategy
    if (typeof strategy === 'function') {
      return this.#carryOut(this.#consult(strategy, offer), { offer, options })
    }
    switch (strategy) {
      case 'wait':
        return undefined
      case 'reject':
        return FULL
      case 'discard-incoming':
        return this.#discard(offer)
      case 'evict-oldest': {
        const { buffer } = this.#parts
        const item = buffer.placeInstead(offer)
        buffer.checkInterruption(item, options)
        buffer.startLifetime(item, offer.lifetime)
        return this.#replace(item)
      }
      case 'evict-lowest':
        return this.#displace(offer)
    }
  }

  /** Does what a custom strategy decided. */
  #carryOut(
    decision: Decision<T>,
    { offer, options }: { readonly offer: Offer<T>; readonly options: WaitOptions | undefined },
  ): EnqueueResult | undefined {
    const { buffer, expirations, refusal } = this.#parts
    // The deadline of the value can have passed while the strategy decided. Nothing makes room for an expired value.
    const isOver =
      decision.kind === 'evict' &&
      offer.lifetime !== undefined &&
      expirations.isOver(offer.lifetime)
    // This can run listeners that use the queue, so the decision is only validated afterwards.
    const refused = interruptionOf(options) ?? refusal()
    if (refused !== undefined) throw refused.reason
    switch (decision.kind) {
      case 'wait':
        return undefined
      case 'reject':
        return FULL
      case 'discard':
        return this.#discard(offer)
      case 'evict': {
        if (isOver) return this.#discard(offer, 'expired')
        const victims = buffer.victims(decision.items, offer.weight)
        const item = buffer.placeInstead(offer, victims)
        buffer.checkInterruption(item, options)
        buffer.startLifetime(item, offer.lifetime)
        return this.#replace(item, victims)
      }
    }
  }

  #consult(
    strategy: (overflow: QueueOverflow<T>) => OverflowAction<T>,
    offer: Offer<T>,
  ): Decision<T> {
    const { buffer, standstill } = this.#parts
    const wasRunning = standstill.begin('overflow strategy')
    try {
      // Reading the action can run application code too.
      return decisionOf(strategy(new OverflowView(offer, buffer)))
    } finally {
      standstill.end(wasRunning)
    }
  }

  /** Accepts the value in place of the victims, or of as many of the oldest values as it takes. */
  #replace(item: Item<T>, victims?: readonly Item<T>[]): AcceptedItem {
    const { buffer } = this.#parts
    if (victims === undefined) this.#evictOldest(item.weight)
    else for (const victim of victims) this.#evict(victim, true)
    buffer.add(item)
    return ACCEPTED
  }

  /** Accepts the value in place of lower priorities, or discards it if they do not make enough room. */
  #displace(offer: Offer<T>): EnqueueResult {
    const { buffer } = this.#parts
    const item = buffer.place(offer.value, offer.weight)
    const victims = buffer.outranked(item)
    if (victims === undefined) {
      buffer.withdraw(item)
      return this.#discard(offer)
    }
    buffer.startLifetime(item, offer.lifetime)
    for (const victim of victims) this.#evict(victim)
    buffer.add(item)
    return ACCEPTED
  }

  #discard({ value }: Offer<T>, reason: DiscardReason = 'overflow'): DiscardedItem {
    this.#parts.discards.add(value, reason)
    return DISCARDED
  }

  #evictOldest(weight: number): void {
    const { buffer } = this.#parts
    for (let item = buffer.first; item !== undefined && !buffer.fits(weight); item = buffer.first) {
      this.#evict(item, true)
    }
  }

  #evict(item: Item<T>, replacing = false): void {
    this.#parts.buffer.delete(item, replacing)
    this.#parts.discards.add(item.value, 'overflow')
  }
}
