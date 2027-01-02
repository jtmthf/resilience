import type { WorkContext } from './call.js'
import { InterruptibleRun } from './interruptible-run.js'
import { Policy } from './policy.js'
import { settled, type Enter, type Run } from './run.js'
import type { Scope } from './scope.js'
import { startedCall, type StartedCall } from './started-call.js'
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
  /**
   * Stops everything in the list from running the work again for this call, for example after an
   * unsafe write. `takeRetry` then returns false.
   */
  readonly preventRetry: () => void
  /**
   * Call it each time before you run `next` again, and do so only if it returns true. That uses up
   * one of the `retries` of the `retry` around this step. It returns false once none are left, if
   * the call must not run again or if this step has ended. Without a `retry` around the step,
   * nothing limits the number.
   */
  readonly takeRetry: () => boolean
}

/**
 * A step of your own. It decides when to call `next`, how often and what to do with the result.
 *
 * A step that only passes a timeout on also passes on the late success behind it. What the step does
 * with a result is then skipped, so check results inside the work.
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
  return new Policy((next) => {
    const around = { step, next }
    return (scope) => new StepRun(around, scope)
  })
}

type Step = <T>(next: Next<T>, context: StepContext) => T | PromiseLike<T>

/** One entry into a step, with everything that it starts. */
class StepRun<T> implements Run<T> {
  readonly result: Promise<T>
  readonly #runs: Run<T>[] = []
  readonly #next: Next<T>
  isOver = false

  constructor({ step, next: enter }: { step: Step; next: Enter }, scope: Scope<T>) {
    const next = (): Promise<T> => {
      if (this.isOver) return Promise.reject(new StepEndedError())
      // Nobody can interrupt a scope that nothing can cancel.
      const run = scope.isCancellable ? new InterruptibleRun(enter, scope.branch()) : enter(scope)
      this.#runs.push(run)
      // A step can ignore how a run ends.
      run.result.catch(() => {})
      return run.result
    }
    const start = (): StartedCall<T> => {
      if (this.isOver) throw new StepEndedError()
      const run = new InterruptibleRun(enter, scope.branch())
      this.#runs.push(run)
      return startedCall(run)
    }
    this.#next = Object.assign(next, { start })
    this.result = this.#settle(step, scope)
  }

  async #settle(step: Step, scope: Scope<T>): Promise<T> {
    try {
      return await step(this.#next, new StepView(scope, this))
    } finally {
      this.isOver = true
    }
  }

  /** A step can return before what it started, which would be slow to find out. */
  get mayStillRun(): boolean {
    return this.#runs.length > 0
  }

  get stopped(): Promise<PromiseSettledResult<T>> {
    return settled(this.result).then((own) => this.#howItEnded(own))
  }

  get released(): Promise<unknown> {
    return settled(this.result).then(() => Promise.all(this.#runs.map(({ released }) => released)))
  }

  /**
   * A failure that the step only passed on, such as a timeout, says less than how the work behind
   * it ended. That can be a success, even if other runs failed or were refused after the timeout.
   */
  async #howItEnded(own: PromiseSettledResult<T>): Promise<PromiseSettledResult<T>> {
    const results = await Promise.all(this.#runs.map(({ result }) => settled(result)))
    const ends = await Promise.all(this.#runs.map(({ stopped }) => stopped))
    if (own.status === 'fulfilled') return own
    const isOwn = (end: PromiseSettledResult<T> | undefined): boolean =>
      end?.status === 'rejected' && end.reason === own.reason
    const passedOn = ends.filter((_, index) => isOwn(results[index]))
    return (
      passedOn.find(({ status }) => status === 'fulfilled') ??
      passedOn.findLast((end) => !isOwn(end)) ??
      own
    )
  }
}

/** Creates only what the step reads. */
class StepView implements StepContext {
  readonly #scope: Scope<unknown>
  readonly #run: { readonly isOver: boolean }
  // Fields, so that they can be destructured.
  readonly preventRetry = (): void => {
    this.#scope.call.retryPrevented = true
  }
  readonly takeRetry = (): boolean => !this.#run.isOver && this.#scope.takeRetry()

  constructor(scope: Scope<unknown>, run: { readonly isOver: boolean }) {
    this.#scope = scope
    this.#run = run
  }

  get signal(): AbortSignal {
    return this.#scope.signal
  }

  get operation(): object {
    return this.#scope.call.operation
  }
}
