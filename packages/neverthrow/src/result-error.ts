import { ResilienceError } from '@resiliencejs/core'

// Registered symbols are shared by every installed copy of the package. A
// change to what an identifier guarantees requires a new identifier.
const RESULT_ERROR = Symbol.for('@resiliencejs/ResultError')

/**
 * How policies see an `err`: as a failure with this error. Policy callbacks can use it to
 * recognize one. `executeResult` never returns it or rejects with it directly.
 */
export class ResultError extends ResilienceError {
  readonly code = 'ERR_RESULT'

  /** The value inside the `err`. The message omits it because it can hold application data. */
  readonly error: unknown

  constructor(error: unknown) {
    super('The work returned an err')
    this.name = 'ResultError'
    this.error = error
  }

  static {
    // Defined on the prototype so subclasses inherit it and instances stay clean.
    Object.defineProperty(this.prototype, RESULT_ERROR, { value: true })
  }

  static override is(this: void, value: unknown): value is ResultError {
    return typeof value === 'object' && value !== null && RESULT_ERROR in value
  }
}
