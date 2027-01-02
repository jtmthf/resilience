import { hasIdentifier, identify } from './error-identity.js'
import { ResilienceError } from './resilience-error.js'

// Registered symbols are shared by every installed copy of the package. A
// change to what an identifier guarantees requires a new identifier.
const SCOPE_DISPOSED_ERROR = Symbol.for('@resiliencejs/ScopeDisposedError')

/** The reason disposal cancels an active scope, also thrown when a disposed scope is used as a parent. */
export class ScopeDisposedError extends ResilienceError {
  readonly code = 'ERR_SCOPE_DISPOSED'

  constructor(message = 'The cancellation scope was disposed') {
    super(message)
    this.name = 'ScopeDisposedError'
  }

  static {
    identify(this.prototype, SCOPE_DISPOSED_ERROR)
  }

  static override is(this: void, value: unknown): value is ScopeDisposedError {
    return hasIdentifier(value, SCOPE_DISPOSED_ERROR)
  }
}
