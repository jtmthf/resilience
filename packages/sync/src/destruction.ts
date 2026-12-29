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

  // Convert a synchronous throw into a rejection so the await below always suspends a microtask,
  // keeping listeners and factories out of the release that started this cleanup.
  #cleanup(value: T): unknown {
    try {
      return this.#destroy ? this.#destroy(value) : dispose(value)
    } catch (error) {
      return Promise.reject(error)
    }
  }

  async #execute(value: T): Promise<void> {
    let outcome: DestructionOutcome
    try {
      await this.#cleanup(value)
      outcome = { failed: false }
    } catch (error) {
      outcome = { failed: true, error }
    }
    this.#active--
    this.#settled(value, outcome)
  }
}
