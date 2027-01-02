import { hasIdentifier, identify } from './error-identity.js'
import { ResilienceError } from './resilience-error.js'

// Registered symbols are shared by every installed copy of the package. A
// change to what an identifier guarantees requires a new identifier.
const DEADLINE_EXCEEDED_ERROR = Symbol.for('@resiliencejs/DeadlineExceededError')

/** The reason an expired deadline cancels its scope. */
export class DeadlineExceededError extends ResilienceError {
  readonly code = 'ERR_DEADLINE_EXCEEDED'

  constructor(message = 'The cancellation scope deadline was exceeded', options?: ErrorOptions) {
    super(message, options)
    this.name = 'DeadlineExceededError'
  }

  static {
    identify(this.prototype, DEADLINE_EXCEEDED_ERROR)
  }

  static override is(this: void, value: unknown): value is DeadlineExceededError {
    return hasIdentifier(value, DEADLINE_EXCEEDED_ERROR)
  }
}
