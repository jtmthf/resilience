import { LinkedQueue, type Linked } from '@resiliencejs/sync/internal'
import type { QueueBounds } from './bounds.js'
import type { Weighed } from './waits.js'

export interface Item<T> extends Weighed<T>, Linked<Item<T>> {}

/** The values that a queue owns, oldest first, and what they add up to. */
export class ItemBuffer<T> {
  readonly #items = new LinkedQueue<Item<T>>()
  readonly #limits: Pick<QueueBounds, 'count' | 'weight'>
  #count = 0
  #weight = 0

  constructor(limits: Pick<QueueBounds, 'count' | 'weight'>) {
    this.#limits = limits
  }

  get first(): Item<T> | undefined {
    return this.#items.first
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

  push(value: T, weight: number): void {
    this.#items.push({ value, weight, previous: undefined, next: undefined })
    this.#count++
    this.#weight += weight
  }

  delete(item: Item<T>): void {
    this.#items.delete(item)
    this.#count--
    // Without a weight limit, the total can exceed what a number holds exactly.
    this.#weight = this.#count === 0 ? 0 : this.#weight - item.weight
  }
}
