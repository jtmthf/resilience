import type { Linked } from '@resiliencejs/sync/internal'
import type { ItemMetadata } from './order.js'
import type { Weighed } from './waits.js'

/** A value that a queue owns. */
export interface Item<T> extends Weighed<T>, Linked<Item<T>> {}

/** A buffered value that leaves by rank. */
export class RankedItem<T> implements Item<T> {
  readonly value: T
  readonly weight: number
  readonly priority: number
  readonly #arrival: number
  #metadata: ItemMetadata | undefined
  previous: Item<T> | undefined = undefined
  next: Item<T> | undefined = undefined
  /** The part of the ranking that holds this item. */
  run: RankedItem<T>[] | undefined

  constructor(value: T, { arrival, weight, priority }: ItemMetadata) {
    this.value = value
    this.weight = weight
    this.priority = priority
    this.#arrival = arrival
  }

  /** Created only for comparators, which receive the same object each time. */
  get metadata(): ItemMetadata {
    this.#metadata ??= Object.freeze({
      arrival: this.#arrival,
      weight: this.weight,
      priority: this.priority,
    })
    return this.#metadata
  }
}

export function isRanked<T>(item: Item<T>): item is RankedItem<T> {
  return item instanceof RankedItem
}
