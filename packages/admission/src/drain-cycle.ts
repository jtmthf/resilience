import { AsyncSignal, type WaitOptions } from '@resiliencejs/sync'

/**
 * How one drain cycle ended. `drained` means that no participants were left, and `resumed` that the
 * controller accepted new ones before that. Cycles are numbered from 1.
 */
export interface DrainResult {
  readonly kind: 'drained' | 'resumed'
  readonly cycle: number
}

/** One drain and everyone who waits for it. Its result never changes. */
export class DrainCycle {
  readonly number: number
  readonly #result = Promise.withResolvers<DrainResult>()
  readonly #told = new AsyncSignal()
  #pending = true

  constructor(number: number) {
    this.number = number
  }

  get pending(): boolean {
    return this.#pending
  }

  /** Fixes the result without running any other code. {@link tell} has to follow. */
  end(kind: DrainResult['kind']): void {
    this.#pending = false
    this.#result.resolve(Object.freeze({ kind, cycle: this.number }))
  }

  /** Ends every wait. This can run abort listeners of overdue deadlines, which can use the controller. */
  tell(): void {
    this.#told.set()
  }

  async wait(options?: WaitOptions): Promise<DrainResult> {
    await this.#told.wait(options)
    return this.#result.promise
  }
}
