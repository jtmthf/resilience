import type { WorkContext } from './call.js'
import { Policy } from './policy.js'
import { settled, WorkView, type Enter, type Run } from './run.js'
import type { Scope } from './scope.js'

/**
 * Answers a failure from inside this piece with a value or a promise. The result type includes
 * that value. The callback gets the original error and a signal governed by enclosing pieces and
 * caller cancellation. It can throw to pass the error on or to report a failure of its own.
 */
export function fallback<Value>(
  recover: (error: unknown, context: WorkContext) => Value,
): Policy<Awaited<Value>> {
  return new Policy<Awaited<Value>>((next) => {
    const recovery = { next, recover }
    return (scope) => new FallbackRun(recovery, scope)
  })
}

class FallbackRun<T, Value> implements Run<T | Awaited<Value>> {
  readonly result: Promise<T | Awaited<Value>>
  readonly #inner: Run<T>
  #startedRecovery = false

  constructor(
    { next, recover }: { next: Enter; recover: (error: unknown, context: WorkContext) => Value },
    scope: Scope<T>,
  ) {
    this.#inner = next(scope)
    this.result = this.#inner.result.catch((error: unknown) => {
      if (scope.cancellation) throw scope.cancellation.reason
      this.#startedRecovery = true
      return Promise.resolve(recover(error, new WorkView(scope)))
    })
  }

  get mayStillRun(): boolean {
    return this.#inner.mayStillRun
  }

  get stopped(): Promise<PromiseSettledResult<T | Awaited<Value>>> {
    return settled(this.result).then(async (own) => {
      const inner = await this.#inner.stopped
      if (own.status === 'fulfilled') return own
      if (!this.#startedRecovery) return inner
      // A conditional fallback can pass the inner error on. A late success still counts then.
      const visible = await settled(this.#inner.result)
      return visible.status === 'rejected' && Object.is(visible.reason, own.reason) ? inner : own
    })
  }

  get released(): Promise<unknown> {
    const release = (): Promise<unknown> => this.#inner.released
    return this.result.then(release, release)
  }
}
