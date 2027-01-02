import type { Enter, Run } from './run.js'
import type { Scope } from './scope.js'

/** A run whose result does not wait for work that ignores the cancellation of its scope. */
export class InterruptibleRun<T> implements Run<T> {
  readonly result: Promise<T>
  readonly #inner: Run<T>

  constructor(enter: Enter, scope: Scope<T>) {
    const { promise, resolve, reject } = Promise.withResolvers<T>()
    this.result = promise
    if (scope.cancellation) reject(scope.cancellation.reason)
    else scope.onCancel(reject)
    const inner = enter(scope)
    this.#inner = inner
    inner.result.then(resolve, reject)
    // Work can outlive a result that settled before anything cancelled it, so wait until it stops.
    if (scope.isAttached) void inner.stopped.then(() => scope.detach())
  }

  get stopped(): Promise<PromiseSettledResult<T>> {
    return this.#inner.stopped
  }
}
