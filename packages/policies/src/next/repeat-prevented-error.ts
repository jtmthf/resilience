import { ResilienceError } from '@resiliencejs/cancellation'

// Shared by every installed copy of the package. A change to what it guarantees needs a new one.
const REPEAT_PREVENTED_ERROR = Symbol.for('@resiliencejs/RepeatPreventedError')

/**
 * A step tried to run work again that must not run twice, because of `retry: false` or
 * `preventRetry()`. The work has run before, and its `cause` is the error of that run. `retry` never
 * repeats it.
 */
export class RepeatPreventedError extends ResilienceError {
  readonly code = 'ERR_REPEAT_PREVENTED'

  constructor(message = 'The work has failed and must not run again', options?: ErrorOptions) {
    super(message, options)
    this.name = 'RepeatPreventedError'
  }

  static {
    Object.defineProperty(this.prototype, REPEAT_PREVENTED_ERROR, { value: true })
  }

  static override is(this: void, value: unknown): value is RepeatPreventedError {
    return typeof value === 'object' && value !== null && REPEAT_PREVENTED_ERROR in value
  }
}
