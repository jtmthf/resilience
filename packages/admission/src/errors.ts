import { ResilienceError } from '@resiliencejs/cancellation'

// Registered symbols are shared by every installed copy of the package. A
// change to what an identifier guarantees requires a new identifier.
const WAITER_LIMIT_ERROR = Symbol.for('@resiliencejs/WaiterLimitError')

/** The reason a queue refuses a caller that would have to wait while too many others do. */
export class WaiterLimitError extends ResilienceError {
  readonly code = 'ERR_WAITER_LIMIT'

  constructor(message = 'Too many callers are already waiting') {
    super(message)
    this.name = 'WaiterLimitError'
  }

  static {
    // Defined on the prototype so subclasses inherit it and instances stay clean.
    Object.defineProperty(this.prototype, WAITER_LIMIT_ERROR, { value: true })
  }

  static override is(this: void, value: unknown): value is WaiterLimitError {
    return typeof value === 'object' && value !== null && WAITER_LIMIT_ERROR in value
  }
}
