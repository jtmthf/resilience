import type { NativeSignal } from './host-types.js'

/** What the work receives before its inputs. */
export interface WorkContext {
  /** Aborts when the work should stop. Pass it on, for example to `fetch`. */
  readonly signal: NativeSignal
}

/** What all tries of one call share. */
export class Call<T> {
  readonly #work: (context: WorkContext) => Promise<T>
  retryPrevented: boolean
  #latest: Promise<T> | undefined
  #operation: object | undefined

  constructor(work: (context: WorkContext) => Promise<T>, retryPrevented: boolean) {
    this.#work = work
    this.retryPrevented = retryPrevented
  }

  /**
   * Runs the work. If it must not run again, this returns what the last run did, so that a step
   * that repeats without asking cannot do harm or hide the error.
   */
  run(context: WorkContext): Promise<T> {
    if (this.retryPrevented && this.#latest) return this.#latest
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
