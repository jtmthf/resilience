import type { NativeSignal } from './host-types.js'
import { RepeatPreventedError } from './repeat-prevented-error.js'

/** What the work receives before its inputs. */
export interface WorkContext {
  /** Aborts when the work should stop. Pass it on, for example to `fetch`. */
  readonly signal: NativeSignal
}

/** What all tries of one call share. */
export class Call<T> {
  readonly #work: (context: WorkContext) => Promise<T>
  retryPrevented: boolean
  /** How many tries have failed, which puts the failures of concurrent retries in order. */
  failures = 0
  #latest: Promise<T> | undefined
  #operation: object | undefined

  constructor(work: (context: WorkContext) => Promise<T>, retryPrevented: boolean) {
    this.#work = work
    this.retryPrevented = retryPrevented
  }

  /**
   * Runs the work, unless it must not run again. A step that repeats without asking then gets the
   * result of the last run, or an error that also ends any retry of its own.
   */
  run(context: WorkContext): Promise<T> {
    if (this.retryPrevented && this.#latest) return this.#latest.catch(preventRepeat)
    this.#latest = this.#start(context)
    return this.#latest
  }

  #start(context: WorkContext): Promise<T> {
    try {
      return this.#work(context)
    } catch (error) {
      return Promise.reject(error)
    }
  }

  /** Created when something first keys its state by the call. */
  get operation(): object {
    this.#operation ??= Object.freeze({})
    return this.#operation
  }
}

function preventRepeat(cause: unknown): never {
  throw new RepeatPreventedError(undefined, { cause })
}
