import type { NativeSignal } from './host-types.js'

/** What the work receives before its inputs. */
export interface WorkContext {
  /** Aborts when the work should stop. Pass it on, for example to `fetch`. */
  readonly signal: NativeSignal
}

/** What all tries of one call share. */
export class Call<T> {
  readonly work: (context: WorkContext) => Promise<T>
  retryPrevented = false
  #operation: object | undefined

  constructor(work: (context: WorkContext) => Promise<T>) {
    this.work = work
  }

  /** Created when something first keys its state by the call. */
  get operation(): object {
    this.#operation ??= Object.freeze({})
    return this.#operation
  }
}
