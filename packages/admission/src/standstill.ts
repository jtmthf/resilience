import type { Delivery } from './delivery.js'

type Decider = 'order' | 'overflow strategy' | 'scheduler' | 'time source'

/** Keeps one queue as it is while application code decides something about its values. */
export class Standstill {
  readonly #delivery: Delivery
  #decider: Decider | undefined

  constructor(delivery: Delivery) {
    this.#delivery = delivery
  }

  get deciding(): boolean {
    return this.#decider !== undefined
  }

  /** @throws {Error} if a decision is being made, which relies on a queue that stands still. */
  refuseReentry(): void {
    if (this.#decider !== undefined) {
      throw new Error(`The queue cannot be used while its ${this.#decider} decides`)
    }
  }

  /** Refuses changes until {@link end} receives what this returns. */
  begin(decider: Decider): Decider | boolean {
    const previous = this.#decider
    this.#decider = decider
    return previous ?? this.#delivery.pause()
  }

  end(previous: Decider | boolean): void {
    if (typeof previous === 'boolean') {
      this.#decider = undefined
      this.#delivery.resume(previous)
    } else {
      this.#decider = previous
    }
  }
}
