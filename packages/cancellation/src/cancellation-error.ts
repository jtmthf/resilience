import { hasIdentifier, identify } from './error-identity.js'
import { ResilienceError } from './resilience-error.js'

// Registered symbols are shared by every installed copy of the package. A
// change to what an identifier guarantees requires a new identifier.
const CANCELLATION_ERROR = Symbol.for('@resiliencejs/CancellationError')

/** The reason a scope is cancelled when its owner gives none. */
export class CancellationError extends ResilienceError {
  readonly code = 'ERR_CANCELLED'

  constructor(message = 'The cancellation scope was cancelled') {
    super(message)
    this.name = 'CancellationError'
  }

  static {
    identify(this.prototype, CANCELLATION_ERROR)
  }

  static override is(this: void, value: unknown): value is CancellationError {
    return hasIdentifier(value, CANCELLATION_ERROR)
  }
}
