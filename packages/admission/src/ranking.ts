import type { Clock } from '@resiliencejs/time'
import { Aging } from './aging.js'
import { RankedItem } from './item.js'
import type { QueuePriority, RankingOptions } from './order.js'
import { SortedItems } from './sorted-items.js'
import type { Standstill } from './standstill.js'

export interface RankingParts {
  readonly standstill: Standstill
  /** Measures how long values wait, if their priorities age. */
  readonly clock: Pick<Clock, 'monotonicNow'> | undefined
}

/** @throws {TypeError | RangeError} if the priority is not a finite number. */
function checkedPriority(priority: number | undefined): number {
  if (priority === undefined) return 0
  if (typeof priority !== 'number') throw new TypeError('Priority must be a number')
  if (!Number.isFinite(priority)) throw new RangeError('Priority must be finite')
  return priority
}

/** Gives each value what it is compared by. */
export class Ranker<T> {
  readonly #priority: QueuePriority<T> | undefined
  readonly #aging: Aging | undefined
  #arrivals = 0

  constructor(
    { priority, ageByOneEvery }: RankingOptions<T>,
    clock: Pick<Clock, 'monotonicNow'> | undefined,
  ) {
    this.#priority = priority
    this.#aging = ageByOneEvery === undefined ? undefined : new Aging(ageByOneEvery, clock)
  }

  /** @throws whatever the priority or clock throws, or an error if either returns something invalid. */
  rank(item: RankedItem<T>): void {
    const prioritize = this.#priority
    item.arrival = this.#arrivals
    if (prioritize === undefined) return
    const priority = checkedPriority(prioritize(item.value))
    item.rank = this.#aging === undefined ? priority : this.#aging.rank(priority)
  }

  /** Counts a value that found its place. */
  accept(): void {
    this.#arrivals++
  }
}

/** Buffered values in the order they will leave. Calls the functions of its order only to place a value. */
export class Ranking<T> {
  readonly #ranker: Ranker<T>
  readonly #items: SortedItems<T>
  readonly #standstill: Standstill

  constructor(order: RankingOptions<T>, { standstill, clock }: RankingParts) {
    this.#ranker = new Ranker(order, clock)
    this.#items = new SortedItems(order.compare)
    this.#standstill = standstill
  }

  get first(): RankedItem<T> | undefined {
    return this.#items.first
  }

  /**
   * Places a value behind those that rank the same.
   *
   * @throws whatever the order or its clock throws, or an error if either returns something invalid.
   * Nothing changed then.
   */
  place(value: T, weight: number): RankedItem<T> {
    const wasRunning = this.#standstill.begin('order')
    try {
      const item = new RankedItem(value, weight)
      this.#ranker.rank(item)
      this.#items.insert(item)
      this.#ranker.accept()
      return item
    } finally {
      this.#standstill.end(wasRunning)
    }
  }

  delete(item: RankedItem<T>): void {
    this.#items.delete(item)
  }

  /** See {@link SortedItems.lastBehind}. */
  lastBehind(item: RankedItem<T>, excess: number): RankedItem<T>[] | undefined {
    return this.#items.lastBehind(item, excess)
  }
}
