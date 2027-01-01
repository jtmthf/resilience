import { MonotonicInstant } from '@resiliencejs/time'
import type { Expiry } from './item.js'

/** Values expire at the same instant in the order that the queue accepted them. */
function isEarlier<T>(left: Expiry<T>, right: Expiry<T>): boolean {
  const compared = MonotonicInstant.compare(left.at, right.at)
  return compared === 0 ? left.order < right.order : compared < 0
}

/** Binary heap of the values that expire. Most are delivered first, so any of them can be deleted. */
export class ExpiryHeap<T> {
  readonly #entries: Expiry<T>[] = []
  #pushed = 0

  get first(): Expiry<T> | undefined {
    return this.#entries[0]
  }

  get size(): number {
    return this.#entries.length
  }

  push(entry: Expiry<T>): void {
    entry.order = this.#pushed++
    this.#entries.push(entry)
    this.#raise(entry, this.#entries.length - 1)
  }

  /** The entry has to be in the heap. */
  delete(entry: Expiry<T>): void {
    const last = this.#entries.pop()
    if (last === undefined || last === entry) return
    this.#raise(last, entry.index)
    this.#lower(last)
  }

  /** Moves an entry from a free place towards the first as far as it goes. */
  #raise(entry: Expiry<T>, from: number): void {
    let index = from
    while (index > 0) {
      const above = (index - 1) >>> 1
      const parent = this.#entries[above]
      if (parent === undefined || !isEarlier(entry, parent)) break
      this.#put(parent, index)
      index = above
    }
    this.#put(entry, index)
  }

  #lower(entry: Expiry<T>): void {
    for (;;) {
      const { index } = entry
      const left = this.#entries[2 * index + 1]
      const right = this.#entries[2 * index + 2]
      const child =
        left !== undefined && right !== undefined && isEarlier(right, left) ? right : left
      if (child === undefined || !isEarlier(child, entry)) return
      this.#put(entry, child.index)
      this.#put(child, index)
    }
  }

  #put(entry: Expiry<T>, index: number): void {
    this.#entries[index] = entry
    entry.index = index
  }
}
