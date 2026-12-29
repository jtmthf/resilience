import { dispose } from './lease.js'

export type DestructionOutcome =
  | { readonly failed: false }
  | { readonly failed: true; readonly error: unknown }

/**
 * Runs the most specific cleanup for each retired resource and counts unfinished destructions.
 * Slots are reserved with `reserve` before callbacks run, so a batch accounts for all of itself
 * before its first destroy call.
 */
export class Destruction<T> {
  #active = 0
  readonly #destroy: ((value: T) => void | PromiseLike<void>) | undefined
  readonly #settled: (value: T, outcome: DestructionOutcome) => void

  constructor(
    destroy: ((value: T) => void | PromiseLike<void>) | undefined,
    settled: (value: T, outcome: DestructionOutcome) => void,
  ) {
    this.#destroy = destroy
    this.#settled = settled
  }

  get active(): number {
    return this.#active
  }

  /** Counts a slot as destroying before its cleanup runs. */
  reserve(): void {
    this.#active++
  }

  /** Runs cleanup for a slot already reserved. Never rejects. */
  run(value: T): Promise<void> {
    return this.#execute(value)
  }

  async #execute(value: T): Promise<void> {
    let outcome: DestructionOutcome
    try {
      await (this.#destroy ? this.#destroy(value) : dispose(value))
      outcome = { failed: false }
    } catch (error) {
      outcome = { failed: true, error }
    }
    this.#active--
    this.#settled(value, outcome)
  }
}
