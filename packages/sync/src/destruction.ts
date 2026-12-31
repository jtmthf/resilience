import type { Resource } from './idle-resources.js'
import { dispose } from './lease.js'

export type DestructionOutcome =
  | { readonly failed: false }
  | { readonly failed: true; readonly error: unknown }

/**
 * Runs the most specific cleanup for each retired resource and counts unfinished destructions.
 * Count the entire selection before cancelling the idle timer or running cleanup. Either
 * callback can reenter the pool and must see every retired slot accounted for.
 */
export class Destruction<T> {
  #active = 0
  readonly #destroy: ((value: T) => void | PromiseLike<void>) | undefined
  readonly #disarmIfEmpty: () => void
  readonly #settled: (value: T, outcome: DestructionOutcome) => void

  constructor({
    destroy,
    disarmIfEmpty,
    settled,
  }: {
    readonly destroy: ((value: T) => void | PromiseLike<void>) | undefined
    readonly disarmIfEmpty: () => void
    readonly settled: (value: T, outcome: DestructionOutcome) => void
  }) {
    this.#destroy = destroy
    this.#disarmIfEmpty = disarmIfEmpty
    this.#settled = settled
  }

  get active(): number {
    return this.#active
  }

  retire(resource: Resource<T>): Promise<void> {
    this.#active++
    this.#disarmIfEmpty()
    return this.#execute(resource.value)
  }

  retireAll(resources: readonly Resource<T>[]): void {
    this.#active += resources.length
    this.#disarmIfEmpty()
    for (const resource of resources) void this.#execute(resource.value)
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
