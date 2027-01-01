import { Fairness, type Award, type Group } from './fairness.js'
import { RankedItem } from './item.js'
import type { FairGroups, RankingOptions } from './order.js'
import { Ranker, type RankingParts } from './ranking.js'
import { SortedItems } from './sorted-items.js'
import type { Standstill } from './standstill.js'

/** A ranked value of one group. */
class GroupedItem<T> extends RankedItem<T> {
  readonly group: Group<SortedItems<T>>

  // oxlint-disable-next-line max-params -- a named object would be allocated for each value
  constructor(value: T, weight: number, group: Group<SortedItems<T>>) {
    super(value, weight)
    this.group = group
  }
}

const isGrouped = <T>(item: RankedItem<T>): item is GroupedItem<T> => item instanceof GroupedItem

const weightOfFirst = <T>({ contents }: Group<SortedItems<T>>): number | undefined =>
  contents.first?.weight

/** Buffered values that leave by the turn of their group, and by rank within it. */
export class FairRanking<T> {
  readonly #fairness: Fairness<T, SortedItems<T>>
  readonly #ranker: Ranker<T>
  readonly #standstill: Standstill
  /** Which group is next, unless the values changed since. */
  #award: Award<SortedItems<T>> | undefined

  constructor(order: FairGroups<T> & RankingOptions<T>, { standstill, clock }: RankingParts) {
    const { compare } = order
    this.#fairness = new Fairness(order, () => new SortedItems(compare))
    this.#ranker = new Ranker(order, clock)
    this.#standstill = standstill
  }

  get groups(): number {
    return this.#fairness.size
  }

  get first(): RankedItem<T> | undefined {
    this.#award ??= this.#fairness.award(weightOfFirst)
    return this.#award?.group.contents.first
  }

  /**
   * Places a value behind those of its group that rank the same.
   *
   * @throws whatever the order or its clock throws, or an error if either returns something invalid.
   * Nothing changed then.
   */
  place(value: T, weight: number): RankedItem<T> {
    const wasRunning = this.#standstill.begin('order')
    try {
      const group = this.#fairness.join(value)
      try {
        const item = new GroupedItem(value, weight, group)
        this.#ranker.rank(item)
        group.contents.insert(item)
        this.#ranker.accept()
        this.#award = undefined
        return item
      } catch (error) {
        this.#fairness.leave(group)
        throw error
      }
    } finally {
      this.#standstill.end(wasRunning)
    }
  }

  /** Charges the group of the {@link first} value, which is about to be delivered. */
  charge(item: RankedItem<T>): void {
    if (this.first === item && this.#award !== undefined) {
      this.#fairness.charge(this.#award, item.weight)
    }
  }

  delete(item: RankedItem<T>): void {
    if (!isGrouped(item)) return
    const { group } = item
    group.contents.delete(item)
    this.#fairness.leave(group)
    this.#award = undefined
  }
}
