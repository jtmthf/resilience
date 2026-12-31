import type { Clock } from '@resiliencejs/time'
import { Aging } from './aging.js'
import { RankedItem } from './item.js'
import type { QueueComparator, QueuePriority, RankedOrder } from './order.js'
import type { Standstill } from './standstill.js'

/** Long enough that there are few runs, and short enough that changing one is cheap. */
const MAX_RUN = 512

/** The first index for which `holds`. It has to hold for all that follow, and is known to for the last. */
function firstIndex<Entry>(entries: readonly Entry[], holds: (entry: Entry) => boolean): number {
  let low = 0
  let high = entries.length - 1
  while (low < high) {
    const middle = (low + high) >>> 1
    const entry = entries[middle]
    if (entry !== undefined && holds(entry)) high = middle
    else low = middle + 1
  }
  return low
}

interface Arrived {
  readonly arrival: number
}

const byArrival = (left: Arrived, right: Arrived): number => left.arrival - right.arrival

/** @throws {TypeError | RangeError} if the priority is not a finite number. */
function checkedPriority(priority: number | undefined): number {
  if (priority === undefined) return 0
  if (typeof priority !== 'number') throw new TypeError('Priority must be a number')
  if (!Number.isFinite(priority)) throw new RangeError('Priority must be finite')
  return priority
}

/**
 * Buffered values in the order they will leave, split into short sorted runs. It
 * calls the functions of its order only to place a value. A heap would also compare
 * to remove the first one, so a comparator that fails could prevent a dequeue.
 */
export class Ranking<T> {
  readonly #priority: QueuePriority<T> | undefined
  readonly #compare: QueueComparator<T> | undefined
  readonly #aging: Aging | undefined
  readonly #standstill: Standstill
  /** None is empty. */
  readonly #runs: RankedItem<T>[][] = []
  #arrivals = 0

  /** `clock` measures how long values wait, if their priorities age. */
  constructor(
    { priority, compare, ageByOneEvery }: RankedOrder<T>,
    parts: {
      readonly standstill: Standstill
      readonly clock: Pick<Clock, 'monotonicNow'> | undefined
    },
  ) {
    this.#priority = priority
    this.#compare = compare
    this.#aging = ageByOneEvery === undefined ? undefined : new Aging(ageByOneEvery, parts.clock)
    this.#standstill = parts.standstill
  }

  get first(): RankedItem<T> | undefined {
    return this.#runs[0]?.[0]
  }

  /**
   * Places a value behind those that rank the same.
   *
   * @throws whatever the order or its clock throws, or an error if either returns something invalid.
   * Nothing changed then.
   */
  place(value: T, weight: number): RankedItem<T> {
    const prioritize = this.#priority
    const wasRunning = this.#standstill.begin('order')
    try {
      const item = new RankedItem(value, weight)
      item.arrival = this.#arrivals
      if (prioritize !== undefined) {
        const priority = checkedPriority(prioritize(value))
        item.rank = this.#aging === undefined ? priority : this.#aging.rank(priority)
      }
      this.#insert(item)
      this.#arrivals++
      return item
    } finally {
      this.#standstill.end(wasRunning)
    }
  }

  delete(item: RankedItem<T>): void {
    const { run } = item
    if (run === undefined) return
    item.run = undefined
    run.splice(run.indexOf(item), 1)
    if (run.length === 0) this.#runs.splice(this.#runs.indexOf(run), 1)
  }

  /**
   * The values that would leave last, as many as it takes to free `excess`, but at
   * least one. Oldest first. Undefined if those behind `item` do not free enough.
   */
  lastBehind(item: RankedItem<T>, excess: number): RankedItem<T>[] | undefined {
    const last: RankedItem<T>[] = []
    let freed = 0
    for (let position = this.#runs.length - 1; position >= 0; position--) {
      const run = this.#runs[position] ?? []
      for (let index = run.length - 1; index >= 0; index--) {
        const other = run[index]
        if (other === undefined || other === item) return undefined
        last.push(other)
        freed += other.weight
        if (freed >= excess) return last.sort(byArrival)
      }
    }
    return undefined
  }

  /** Finishes every comparison before it changes anything. */
  #insert(item: RankedItem<T>): void {
    let run = this.#runs.at(-1)
    if (run === undefined) {
      run = []
      this.#runs.push(run)
    }
    let index = run.length
    const last = run.at(-1)
    // Most values go last, such as all those with the same priority.
    if (last !== undefined && this.#isAhead(item, last)) {
      const isAhead = (other: RankedItem<T> | undefined): boolean =>
        other !== undefined && this.#isAhead(item, other)
      run = this.#runs[firstIndex(this.#runs, (each) => isAhead(each.at(-1)))] ?? run
      index = firstIndex(run, isAhead)
    }
    run.splice(index, 0, item)
    item.run = run
    if (run.length > MAX_RUN) this.#split(run)
  }

  #isAhead(item: RankedItem<T>, other: RankedItem<T>): boolean {
    const compare = this.#compare
    if (compare === undefined) return item.rank > other.rank
    const result: unknown = compare(item.value, other.value, item.metadata, other.metadata)
    if (typeof result === 'number' && !Number.isNaN(result)) return result < 0
    throw new TypeError('Expected order.compare to return a number')
  }

  #split(run: RankedItem<T>[]): void {
    const rest = run.splice(run.length >>> 1)
    for (const item of rest) item.run = rest
    this.#runs.splice(this.#runs.indexOf(run) + 1, 0, rest)
  }
}
