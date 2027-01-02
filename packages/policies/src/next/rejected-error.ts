import { ResilienceError } from '@resiliencejs/cancellation'

// Shared by every installed copy of the package. A change to what it guarantees needs a new one.
const REJECTED_ERROR = Symbol.for('@resiliencejs/RejectedError')

/**
 * A piece of a policy refused to run the work, so nothing happened. `retry` never repeats it. Throw
 * it, or a subclass with a `code` of its own, from a step that refuses.
 */
export class RejectedError extends ResilienceError {
  readonly code: string = 'ERR_REJECTED'

  constructor(message = 'The work was refused and did not run', options?: ErrorOptions) {
    super(message, options)
    this.name = 'RejectedError'
  }

  static {
    Object.defineProperty(this.prototype, REJECTED_ERROR, { value: true })
  }

  static override is(this: void, value: unknown): value is RejectedError {
    return typeof value === 'object' && value !== null && REJECTED_ERROR in value
  }
}
