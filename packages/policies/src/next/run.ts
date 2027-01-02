import type { Scope } from './scope.js'

/** One entry into a piece of a policy, or into the work itself. */
export interface Run<T> {
  /** What the piece outside receives. It can settle while work is still running. */
  readonly result: Promise<T>
  /** How everything inside really ended, once nothing runs any more. Never rejects. */
  readonly stopped: Promise<PromiseSettledResult<T>>
  /** Whether work can still be running. Ask only once the result has settled. */
  readonly mayStillRun: boolean
  /**
   * Resolves once cancelling the scope outside would reach nothing more, because everything inside
   * has stopped or was already cancelled. Work that ignores its signal can still be running.
   */
  readonly released: Promise<unknown>
}

export type Enter = <T>(scope: Scope<T>) => Run<T>

/** Puts one piece around whatever it protects. */
export type Layer<Added = never> = (next: Enter) => <T>(scope: Scope<T>) => Run<T | Added>

/** A run that is over as soon as its result settles. */
class DirectRun<T> implements Run<T> {
  readonly result: Promise<T>

  get mayStillRun(): boolean {
    return false
  }

  constructor(result: Promise<T>) {
    this.result = result
  }

  get stopped(): Promise<PromiseSettledResult<T>> {
    return settled(this.result)
  }

  get released(): Promise<unknown> {
    return settled(this.result)
  }
}

export function settled<T>(promise: Promise<T>): Promise<PromiseSettledResult<T>> {
  return promise.then(
    (value) => ({ status: 'fulfilled', value }),
    (reason: unknown) => ({ status: 'rejected', reason }),
  )
}

/** Starts nothing once the scope is cancelled, and turns what a piece throws into its result. */
export function guarded(enter: Enter): Enter {
  return (scope) => {
    if (scope.cancellation) return new DirectRun(Promise.reject(scope.cancellation.reason))
    try {
      return enter(scope)
    } catch (error) {
      return new DirectRun(Promise.reject(error))
    }
  }
}

/** Reads the signal only when the work does. */
export class WorkView {
  readonly #scope: Scope<unknown>

  constructor(scope: Scope<unknown>) {
    this.#scope = scope
  }

  get signal(): AbortSignal {
    return this.#scope.signal
  }
}

export const enterWork: Enter = /* @__PURE__ */ guarded(
  (scope) => new DirectRun(scope.call.run(new WorkView(scope))),
)
