import { LinkedQueue } from '@resiliencejs/sync/internal'
import type { QueueBounds } from './bounds.js'
import { isRanked, type Item } from './item.js'
import type { Ranking } from './ranking.js'

/** The values that a queue owns, oldest first, which of them leaves next and what they add up to. */
export class ItemBuffer<T> {
  readonly #items = new LinkedQueue<Item<T>>()
  readonly #limits: Pick<QueueBounds, 'count' | 'weight'>
  /** Undefined if values leave in the order they arrived. */
  readonly #ranking: Ranking<T> | undefined
  #count = 0
  #weight = 0

  constructor(limits: Pick<QueueBounds, 'count' | 'weight'>, ranking: Ranking<T> | undefined) {
    this.#limits = limits
    this.#ranking = ranking
  }

  /** The oldest value. */
  get first(): Item<T> | undefined {
    return this.#items.first
  }

  /** The value to deliver next. */
  get next(): Item<T> | undefined {
    return this.#ranking === undefined ? this.#items.first : this.#ranking.first
  }

  get count(): number {
    return this.#count
  }

  get weight(): number {
    return this.#weight
  }

  fits(weight: number): boolean {
    return this.#count < this.#limits.count && this.#weight + weight <= this.#limits.weight
  }

  /**
   * Finds the place of a value among the others. The caller then has to
   * {@link add} or {@link withdraw} the item before anything else happens.
   *
   * @throws whatever ranking it throws. Nothing changed then.
   */
  place(value: T, weight: number): Item<T> {
    if (this.#ranking !== undefined) return this.#ranking.place(value, weight)
    return { value, weight, previous: undefined, next: undefined }
  }

  add(item: Item<T>): void {
    this.#items.push(item)
    this.#count++
    this.#weight += item.weight
  }

  withdraw(item: Item<T>): void {
    if (this.#ranking !== undefined && isRanked(item)) this.#ranking.delete(item)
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
   * @throws {TypeError} if the values are not ranked.
   */
  outranked(item: Item<T>): Item<T>[] | undefined {
    if (this.#ranking === undefined || !isRanked(item)) {
      throw new TypeError('Only ranked values can outrank others')
    }
    // Removing any item makes room for another by count.
    return this.#ranking.lastBehind(item, this.#weight + item.weight - this.#limits.weight)
  }

  delete(item: Item<T>): void {
    this.withdraw(item)
    this.#items.delete(item)
    this.#count--
    // Without a weight limit, the total can exceed what a number holds exactly.
    this.#weight = this.#count === 0 ? 0 : this.#weight - item.weight
  }
}
