import type { WaitOptions } from '@resiliencejs/sync'
import { LinkedQueue } from '@resiliencejs/sync/internal'
import type { QueueBounds } from './bounds.js'
import type { Expirations } from './expirations.js'
import { FairRanking } from './fair-ranking.js'
import { isRanked, type Item } from './item.js'
import type { Lifetime } from './lifetime.js'
import { Ranking } from './ranking.js'
import { isScheduled, type ScheduledItem } from './scheduled-item.js'
import { Scheduler } from './scheduler.js'
import type { Weighed } from './waits.js'

/** Decides which value leaves next. */
export type ItemOrder<T> = Ranking<T> | FairRanking<T> | Scheduler<T>

interface BufferParts<T> {
  readonly order: ItemOrder<T> | undefined
  readonly expirations: Expirations<T>
}

/** The values that a queue owns, oldest first, which of them leaves next and what they add up to. */
export class ItemBuffer<T> {
  readonly #items = new LinkedQueue<Item<T>>()
  readonly #limits: Pick<QueueBounds, 'count' | 'weight'>
  /** Undefined if values leave in the order they arrived. */
  readonly #ranking: Ranking<T> | FairRanking<T> | undefined
  /** Set if a custom scheduler selects the values that leave. */
  readonly #scheduler: Scheduler<T> | undefined
  readonly #expirations: Expirations<T>
  #count = 0
  #weight = 0

  constructor(
    limits: Pick<QueueBounds, 'count' | 'weight'>,
    { order, expirations }: BufferParts<T>,
  ) {
    this.#limits = limits
    this.#expirations = expirations
    this.#scheduler = order instanceof Scheduler ? order : undefined
    this.#ranking = order instanceof Scheduler ? undefined : order
  }

  /** The oldest value. */
  get first(): Item<T> | undefined {
    return this.#items.first
  }

  /** Whether a custom scheduler decides, which can hold values back. */
  get scheduled(): boolean {
    return this.#scheduler !== undefined
  }

  /** Why the scheduler failed, if it did when no call could be told. */
  get failure(): { readonly reason: unknown } | undefined {
    return this.#scheduler?.failure
  }

  /** The value to deliver next. With a scheduler, there is one only while its choice stands. */
  get next(): Item<T> | undefined {
    if (this.#scheduler !== undefined) return this.#scheduler.selected
    return this.#ranking === undefined ? this.#items.first : this.#ranking.first
  }

  get count(): number {
    return this.#count
  }

  get weight(): number {
    return this.#weight
  }

  /** The number of groups that have values. Zero if the order is not fair. */
  get groups(): number {
    if (this.#scheduler !== undefined) return this.#scheduler.groups
    return this.#ranking instanceof FairRanking ? this.#ranking.groups : 0
  }

  fits(weight: number): boolean {
    return this.#count < this.#limits.count && this.#weight + weight <= this.#limits.weight
  }

  /**
   * Finds the place of a value among the others. The caller then has to
   * {@link add} or {@link withdraw} the item before anything else happens.
   *
   * @throws whatever ranking it or a scheduler that has to choose throws. Nothing changed then.
   */
  place(value: T, weight: number): Item<T> {
    if (this.#scheduler !== undefined) {
      const item = this.#scheduler.receive(value, weight)
      if (this.#scheduler.awaited) this.#scheduler.anticipate(this.#scheduledItems(), item)
      return item
    }
    if (this.#ranking !== undefined) return this.#ranking.place(value, weight)
    return { value, weight, previous: undefined, next: undefined, expiry: undefined }
  }

  /**
   * Like {@link place}, for a value that needs the space of others: the `victims`, or as
   * many of the oldest as it takes. The caller has to delete those before it adds the item.
   */
  placeInstead({ value, weight }: Weighed<T>, victims?: readonly Item<T>[]): Item<T> {
    if (this.#scheduler === undefined) return this.place(value, weight)
    const item = this.#scheduler.receive(value, weight)
    if (this.#scheduler.awaited) {
      this.#scheduler.anticipate(this.#scheduledItems(victims ?? this.#oldest(weight)), item)
    }
    return item
  }

  checkInterruption(item: Item<T>, options: WaitOptions | undefined): void {
    if (options !== undefined && this.#scheduler !== undefined && isScheduled(item)) {
      this.#scheduler.checkInterruption(item, options)
    }
  }

  /**
   * Starts the lifetime of an item that was placed, if it has one, as the last step before {@link add}.
   *
   * @throws whatever the time source throws. The item is withdrawn then.
   */
  startLifetime(item: Item<T>, lifetime: Lifetime | undefined): void {
    if (lifetime === undefined) return
    try {
      this.#expirations.start(item, lifetime)
    } catch (error) {
      this.withdraw(item)
      throw error
    }
  }

  add(item: Item<T>): void {
    this.#items.push(item)
    this.#count++
    this.#weight += item.weight
    if (this.#scheduler === undefined || !isScheduled(item)) return
    item.held = true
    this.#scheduler.added(item)
  }

  /** Whether a scheduled item can still be delivered after application code ran. Others are taken before any does. */
  stands(item: Item<T>): boolean {
    return this.#scheduler === undefined || !isScheduled(item) || this.#scheduler.stands(item)
  }

  /**
   * Asks the scheduler for the value to deliver now.
   *
   * @throws whatever choosing it throws.
   */
  select(): Item<T> | undefined {
    return this.first === undefined ? undefined : this.#scheduler?.select(this.#scheduledItems())
  }

  /**
   * Returns whether there is a value to deliver to a consumer that waits. If a scheduler
   * holds back all of them, it is asked again after a change or at the time it chose.
   *
   * @throws whatever choosing the value throws.
   */
  prepare(joining = false): boolean {
    if (this.first === undefined) return false
    return this.#scheduler?.prepare(this.#scheduledItems, joining) ?? true
  }

  /** Makes the scheduler decide again, because the queue closed. */
  forgetChoice(): void {
    this.#scheduler?.forget()
  }

  /** Drops the choice of the scheduler, and its timer, if no consumer waits for it anymore. */
  forgetIdleChoice(): void {
    if (this.#scheduler?.awaited === false) this.#scheduler.forget()
  }

  /** Marks the scheduler as failed. The values stay. */
  failScheduler(reason: unknown): void {
    this.#scheduler?.fail(reason)
  }

  withdraw(item: Item<T>): void {
    if (item.expiry !== undefined) this.#expirations.forget(item)
    if (this.#ranking !== undefined && isRanked(item)) this.#ranking.delete(item)
    else if (this.#scheduler !== undefined && isScheduled(item)) this.#scheduler.withdrawn(item)
  }

  toArray(): Item<T>[] {
    return this.#items.toArray()
  }

  /**
   * The nominated items, oldest first. There has to be at least one.
   *
   * @throws {TypeError} if any of them has left.
   * @throws {RangeError} if removing them would not make room for `weight`.
   */
  victims(nominated: ReadonlySet<Item<T>>, weight: number): Item<T>[] {
    const victims: Item<T>[] = []
    let freed = 0
    let item = this.first
    while (item !== undefined && victims.length < nominated.size) {
      if (nominated.has(item)) {
        victims.push(item)
        freed += item.weight
      }
      item = item.next
    }
    if (victims.length < nominated.size) {
      throw new TypeError('The queue does not hold every entry to evict')
    }
    // Removing any item makes room for another by count, so only the weight can still be too much.
    if (this.#weight - freed + weight > this.#limits.weight) {
      throw new RangeError('Evicting these entries does not make enough room')
    }
    return victims
  }

  /**
   * The values to evict for one that was placed but not added: as many of the
   * lowest-ranked as make room for it, oldest first. Undefined if that would take
   * any that rank as high.
   *
   * @throws {TypeError} if the values are not ranked, or only within groups.
   */
  outranked(item: Item<T>): Item<T>[] | undefined {
    if (!(this.#ranking instanceof Ranking) || !isRanked(item)) {
      throw new TypeError('Only values that are all ranked together can outrank others')
    }
    // Removing any item makes room for another by count.
    return this.#ranking.lastBehind(item, this.#weight + item.weight - this.#limits.weight)
  }

  /** Removes a value for a consumer, which counts towards the share of its group. */
  deliver(item: Item<T>): void {
    if (this.#ranking instanceof FairRanking && isRanked(item)) this.#ranking.charge(item)
    else if (this.#scheduler !== undefined && isScheduled(item)) this.#scheduler.charge(item)
    this.delete(item)
  }

  delete(item: Item<T>, replacing = false): void {
    this.withdraw(item)
    this.#items.delete(item)
    this.#count--
    // Without a weight limit, the total can exceed what a number holds exactly.
    this.#weight = this.#count === 0 ? 0 : this.#weight - item.weight
    if (this.#scheduler === undefined || !isScheduled(item)) return
    item.held = false
    if (!replacing) this.#scheduler.forget()
  }

  /** The items as the scheduler sees them, oldest first, without those that are leaving. */
  readonly #scheduledItems = (leaving?: readonly Item<T>[]): ScheduledItem<T>[] => {
    const without = leaving && new Set(leaving)
    const items: ScheduledItem<T>[] = []
    for (let item = this.first; item !== undefined; item = item.next) {
      if (isScheduled(item) && without?.has(item) !== true) items.push(item)
    }
    return items
  }

  /** As many of the oldest items as have to leave to make room for `weight`. */
  #oldest(weight: number): Item<T>[] {
    const oldest: Item<T>[] = []
    let left = this.#weight
    let item = this.first
    while (
      item !== undefined &&
      (this.#count - oldest.length >= this.#limits.count || left + weight > this.#limits.weight)
    ) {
      oldest.push(item)
      left -= item.weight
      item = item.next
    }
    return oldest
  }
}
