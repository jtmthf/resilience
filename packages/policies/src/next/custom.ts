import type { WorkContext } from './call.js'
import { InterruptibleRun } from './interruptible-run.js'
import { Policy } from './policy.js'
import { settled, type Enter, type Run } from './run.js'
import type { Scope } from './scope.js'
import { startCall, type StartedCall } from './started-call.js'
import { StepEndedError } from './step-ended-error.js'

/** Runs what a step protects: the rest of the list and the work. */
export interface Next<T> {
  (): Promise<T>
  /** Also tells when the work has really stopped and how it ended, and can cancel it alone. */
  readonly start: () => StartedCall<T>
}

/** What a step of your own can use besides `next`. */
export interface StepContext extends WorkContext {
  /** The same object for every try of one call. Use it as a `WeakMap` key for state of your own. */
  readonly operation: object
  /** Forbids every step of this call to run the work again, for example after an unsafe write. */
  readonly preventRetry: () => void
  /** Whether a step forbade repetition. Check it before you call `next` again. */
  readonly retryPrevented: boolean
}

/**
 * A step of your own. It decides when to call `next`, how often and what to do with the result.
 *
 * ```ts
 * const logged = custom(async (next) => {
 *   const startedAt = performance.now()
 *   try {
 *     return await next()
 *   } finally {
 *     console.log(`Took ${performance.now() - startedAt} ms`)
 *   }
 * })
 * ```
 */
export function custom(step: Step): Policy {
  return new Policy((next) => (scope) => new StepRun({ step, next }, scope))
}

type Step = <T>(next: Next<T>, context: StepContext) => T | PromiseLike<T>

/** One entry into a step, with everything that it starts. */
class StepRun<T> implements Run<T> {
  readonly result: Promise<T>
  readonly #runs: Run<T>[] = []
  #ended = false

  constructor({ step, next: enter }: { step: Step; next: Enter }, scope: Scope<T>) {
    const next = (): Promise<T> => {
      if (this.#ended) return Promise.reject(new StepEndedError())
      // Nobody can interrupt a scope that nothing can cancel.
      const run = scope.isCancellable ? new InterruptibleRun(enter, scope.branch()) : enter(scope)
      this.#runs.push(run)
      // A step can ignore how a run ends.
      run.result.catch(() => {})
      return run.result
    }
    const start = (): StartedCall<T> => {
      if (this.#ended) throw new StepEndedError()
      const call = startCall(enter, scope.branch())
      this.#runs.push(call)
      return call
    }
    const runStep = async (): Promise<T> =>
      step(Object.assign(next, { start }), new StepView(scope))
    const end = (): void => {
      this.#ended = true
    }
    this.result = runStep()
    this.result.then(end, end)
  }

  get stopped(): Promise<PromiseSettledResult<T>> {
    return settled(this.result).then((own) => this.#howItEnded(own))
  }

  /** A failure that the step only passed on ends as the work behind it does, perhaps in success. */
  async #howItEnded(own: PromiseSettledResult<T>): Promise<PromiseSettledResult<T>> {
    const results = await Promise.all(this.#runs.map(({ result }) => settled(result)))
    const ends = await Promise.all(this.#runs.map(({ stopped }) => stopped))
    if (own.status === 'fulfilled') return own
    const passedOn = results.findLastIndex(
      (result) => result.status === 'rejected' && result.reason === own.reason,
    )
    return ends[passedOn] ?? own
  }
}

/** Creates only what the step reads. */
class StepView implements StepContext {
  readonly #scope: Scope<unknown>
  // A field, so that it can be destructured.
  readonly preventRetry = (): void => {
    this.#scope.call.retryPrevented = true
  }

  constructor(scope: Scope<unknown>) {
    this.#scope = scope
  }

  get signal(): AbortSignal {
    return this.#scope.signal
  }

  get operation(): object {
    return this.#scope.call.operation
  }

  get retryPrevented(): boolean {
    return this.#scope.call.retryPrevented
  }
}
