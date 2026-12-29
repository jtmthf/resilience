/** An entry's neighbors, stored on the entry so that leaving from any position takes constant time. */
export interface Linked<Entry> {
  previous: Entry | undefined
  next: Entry | undefined
}

/**
 * A queue in arrival order, except for entries put first. An entry belongs to at most one queue at a time.
 *
 * A Set also deletes in constant time, but finding its first entry can scan
 * those deleted before it, which makes draining a long queue quadratic.
 */
export class LinkedQueue<Entry extends Linked<Entry>> {
  #first: Entry | undefined
  #last: Entry | undefined

  get first(): Entry | undefined {
    return this.#first
  }

  get last(): Entry | undefined {
    return this.#last
  }

  push(entry: Entry): void {
    entry.previous = this.#last
    if (this.#last === undefined) this.#first = entry
    else this.#last.next = entry
    this.#last = entry
  }

  /** Puts an entry ahead of all others. */
  unshift(entry: Entry): void {
    entry.next = this.#first
    if (this.#first === undefined) this.#last = entry
    else this.#first.previous = entry
    this.#first = entry
  }

  /** Removes an entry that is in this queue. */
  delete(entry: Entry): void {
    const { previous, next } = entry
    if (previous === undefined) this.#first = next
    else previous.next = next
    if (next === undefined) this.#last = previous
    else next.previous = previous
    entry.previous = undefined
    entry.next = undefined
  }

  /** The entries as they are now, so that the queue can change while they are visited. */
  toArray(): Entry[] {
    const entries: Entry[] = []
    for (let entry = this.#first; entry !== undefined; entry = entry.next) entries.push(entry)
    return entries
  }
}
