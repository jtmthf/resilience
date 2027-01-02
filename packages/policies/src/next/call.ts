import type { NativeSignal } from './host-types.js'
import { RepeatPreventedError } from './repeat-prevented-error.js'

/** What the work receives before its inputs. */
export interface WorkContext {
  /** Aborts when the work should stop. Pass it on, for example to `fetch`. */
  readonly signal: NativeSignal
}

/** Why a retry has yet to succeed. */
export interface Failure {
  readonly error: unknown
  /** Counts up within a call, so that concurrent retries can be compared. */
  readonly order: number
}

/** What all tries of one call share. */
export class Call<T> {
  readonly #work: (context: WorkContext) => Promise<T>
  retryPrevented: boolean
  /**
   * The latest failure of each retry that goes on, by its scope. Kept here because most calls never
   * fail, and a field would make every scope larger.
   */
  failures: Map<object, Failure> | undefined
  #failureCount = 0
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

  /** Replaces the earlier failure of the same retry. */
  recordFailure(retry: object, error: unknown): void {
    this.failures ??= new Map()
    this.#failureCount += 1
    this.failures.set(retry, { error, order: this.#failureCount })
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
