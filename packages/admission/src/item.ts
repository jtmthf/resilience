import type { Linked } from '@resiliencejs/sync/internal'
import type { ItemMetadata } from './order.js'
import type { Weighed } from './waits.js'

/** A value that a queue owns. */
export interface Item<T> extends Weighed<T>, Linked<Item<T>> {}

/** A buffered value that leaves by rank. */
export class RankedItem<T> implements Item<T> {
  readonly value: T
  readonly weight: number
  /** Both are set before anything reads the metadata, which never changes. */
  arrival = 0
  /** What the order's function returned, or how it ranks if priorities age. No comparator sees that. */
  priority = 0
  #metadata: ItemMetadata | undefined
  previous: Item<T> | undefined = undefined
  next: Item<T> | undefined = undefined
  /** The part of the ranking that holds this item. */
  run: RankedItem<T>[] | undefined

  constructor(value: T, weight: number) {
    this.value = value
    this.weight = weight
  }

  /** Created only for comparators, which receive the same object each time. */
  get metadata(): ItemMetadata {
    this.#metadata ??= Object.freeze({
      arrival: this.arrival,
      weight: this.weight,
      priority: this.priority,
    })
    return this.#metadata
  }
}

export function isRanked<T>(item: Item<T>): item is RankedItem<T> {
  return item instanceof RankedItem
}
