import { DeadlineExceededError } from '@resiliencejs/cancellation'

// Shared by every installed copy of the package. A change to what it guarantees needs a new one.
const TIMEOUT_ERROR = Symbol.for('@resiliencejs/TimeoutError')

/**
 * The time limit of a `timeout` ran out. If it ended a retry, `cause` is the error of the last try
 * that had failed. Code that recognizes a `DeadlineExceededError`, or its
 * `code`, recognizes this too.
 */
export class TimeoutError extends DeadlineExceededError {
  constructor(message = 'The call timed out', options?: ErrorOptions) {
    super(message, options)
    this.name = 'TimeoutError'
  }

  static {
    Object.defineProperty(this.prototype, TIMEOUT_ERROR, { value: true })
  }

  static override is(this: void, value: unknown): value is TimeoutError {
    return typeof value === 'object' && value !== null && TIMEOUT_ERROR in value
  }
}
