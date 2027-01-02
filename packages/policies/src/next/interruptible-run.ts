import type { Enter, Run } from './run.js'
import type { Scope } from './scope.js'

/** A run whose result does not wait for work that ignores the cancellation of its scope. */
export class InterruptibleRun<T> implements Run<T> {
  readonly result: Promise<T>
  readonly #inner: Run<T>
  readonly #scope: Scope<T>

  constructor(enter: Enter, scope: Scope<T>) {
    const { promise, resolve, reject } = Promise.withResolvers<T>()
    this.result = promise
    this.#scope = scope
    if (scope.cancellation) reject(scope.cancellation.reason)
    else scope.onCancel(reject)
    const inner = enter(scope)
    this.#inner = inner
    // Asked for before the result, so that the caller's signal is forgotten before they hear it.
    if (scope.isAttached) void inner.released.then(() => scope.detach())
    inner.result.then(
      (value) => {
        scope.countdown?.stop()
        resolve(value)
      },
      (error: unknown) => {
        scope.countdown?.stop()
        reject(error)
      },
    )
  }

  cancel(reason: unknown): void {
    this.#scope.cancel(reason)
  }

  get mayStillRun(): boolean {
    return this.#scope.cancellation !== undefined || this.#inner.mayStillRun
  }

  get stopped(): Promise<PromiseSettledResult<T>> {
    return this.#inner.stopped
  }

  get released(): Promise<unknown> {
    return this.#scope.detached
  }
}
