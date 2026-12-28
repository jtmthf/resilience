import { ResilienceError } from '@resiliencejs/cancellation'

// Registered symbols are shared by every installed copy of the package. A
// change to what an identifier guarantees requires a new identifier.
const CLOSED_ERROR = Symbol.for('@resiliencejs/ClosedError')

/** The error a closed synchronization primitive reports instead of admitting a caller. */
export class ClosedError extends ResilienceError {
  readonly code = 'ERR_CLOSED'

  constructor(message = 'The synchronization primitive was closed') {
    super(message)
    this.name = 'ClosedError'
  }

  static {
    // Defined on the prototype so subclasses inherit it and instances stay clean.
    Object.defineProperty(this.prototype, CLOSED_ERROR, { value: true })
  }

  static override is(this: void, value: unknown): value is ClosedError {
    return typeof value === 'object' && value !== null && CLOSED_ERROR in value
  }
}
