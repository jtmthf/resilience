import { ResilienceError } from '@resiliencejs/cancellation'

// Registered symbols are shared by every installed copy of the package. A
// change to what an identifier guarantees requires a new identifier.
const REJECTION_ERROR = Symbol.for('@resiliencejs/RejectionError')
const CONTINUATION_CLOSED_ERROR = Symbol.for('@resiliencejs/ContinuationClosedError')

// Defined on the prototype so subclasses inherit it and instances stay clean.
export function identify(prototype: object, identifier: symbol): void {
  Object.defineProperty(prototype, identifier, { value: true })
}

export function hasIdentifier(value: unknown, identifier: symbol): boolean {
  return typeof value === 'object' && value !== null && identifier in value
}

/**
 * The reason a policy or the kernel refused to continue an operation. Policies
 * can extend it with their own `code` and metadata.
 */
export class RejectionError extends ResilienceError {
  readonly code: string = 'ERR_REJECTED'

  constructor(message = 'The operation was rejected', options?: ErrorOptions) {
    super(message, options)
    this.name = 'RejectionError'
  }

  static {
    identify(this.prototype, REJECTION_ERROR)
  }

  static override is(this: void, value: unknown): value is RejectionError {
    return hasIdentifier(value, REJECTION_ERROR)
  }
}

/** The reason a continuation refuses a call made after its policy, or one around it, returned. */
export class ContinuationClosedError extends RejectionError {
  override readonly code = 'ERR_CONTINUATION_CLOSED'

  constructor(message = 'The policy invocation that owns this continuation has ended') {
    super(message)
    this.name = 'ContinuationClosedError'
  }

  static {
    identify(this.prototype, CONTINUATION_CLOSED_ERROR)
  }

  static override is(this: void, value: unknown): value is ContinuationClosedError {
    return hasIdentifier(value, CONTINUATION_CLOSED_ERROR)
  }
}
