import { ResilienceError } from '@resiliencejs/core'
import { hasIdentifier, identify } from './identity.js'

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
    identify(this.prototype, RESULT_ERROR)
  }

  static override is(this: void, value: unknown): value is ResultError {
    return hasIdentifier(value, RESULT_ERROR)
  }
}
