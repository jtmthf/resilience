interface Turn<T> {
  readonly group: string
  readonly values: T[]
  credit: number
}

interface RoundOptions<T> {
  readonly groupOf: (value: T) => string
  readonly shareOf: (group: string) => number
  readonly weigh: (value: T) => number
  /** The value of one group that leaves next, or undefined if all are held back. */
  readonly next: (values: readonly T[]) => T | undefined
}

/** Deficit round robin with lists, one turn at a time. */
export class Rounds<T> {
  readonly #options: RoundOptions<T>
  #ring: Turn<T>[] = []
  #inTurn = false
  /** Whether any group was held back with part of its turn left. */
  lostTurn = false

  constructor(options: RoundOptions<T>) {
    this.#options = options
  }

  get groups(): number {
    return this.#ring.length
  }

  add(value: T): void {
    const group = this.#options.groupOf(value)
    const turn = this.#ring.find((each) => each.group === group)
    if (turn === undefined) this.#ring.push({ group, values: [value], credit: 0 })
    else turn.values.push(value)
  }

  take(): T | undefined {
    const { next: nextOf, shareOf, weigh } = this.#options
    if (!this.#ring.some(({ values }) => nextOf(values) !== undefined)) return undefined
    for (;;) {
      const [turn] = this.#ring
      if (turn === undefined) return undefined
      const next = nextOf(turn.values)
      if (next !== undefined && !this.#inTurn) {
        turn.credit += shareOf(turn.group)
        this.#inTurn = true
      }
      if (next !== undefined && weigh(next) <= turn.credit) {
        turn.credit -= weigh(next)
        this.remove(next)
        return next
      }
      // What is left of a turn is lost if the group was held back in it.
      if (next === undefined && this.#inTurn) {
        if (turn.credit > 0) this.lostTurn = true
        turn.credit = 0
      }
      this.#ring = [...this.#ring.slice(1), turn]
      this.#inTurn = false
    }
  }

  remove(value: T): void {
    const turn = this.#ring.find(({ values }) => values.includes(value))
    if (turn === undefined) return
    turn.values.splice(turn.values.indexOf(value), 1)
    if (turn.values.length > 0) return
    if (this.#ring[0] === turn) this.#inTurn = false
    this.#ring = this.#ring.filter((other) => other !== turn)
  }
}
