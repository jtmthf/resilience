import { ResilienceError } from '@resilience/cancellation'
import type { ClassifiedOutcome } from './classification.js'
import type { RepetitionDenialReason } from './repetition.js'

// Registered symbols are shared by every installed copy of the package. A
// change to what an identifier guarantees requires a new identifier.
const REJECTION_ERROR = Symbol.for('@resilience/RejectionError')
const CONTINUATION_CLOSED_ERROR = Symbol.for('@resilience/ContinuationClosedError')
const UNSAFE_REPETITION_ERROR = Symbol.for('@resilience/UnsafeRepetitionError')

// Defined on the prototype so subclasses inherit it and instances stay clean.
function identify(prototype: RejectionError, identifier: symbol): void {
  Object.defineProperty(prototype, identifier, { value: true })
}

function hasIdentifier(value: unknown, identifier: symbol): boolean {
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

/** The reason the kernel refuses to invoke work that it cannot establish is safe to repeat. */
export class UnsafeRepetitionError extends RejectionError {
  override readonly code = 'ERR_UNSAFE_REPETITION'

  /** The safety rule that another attempt would have broken. */
  readonly reason: RepetitionDenialReason
  /**
   * The settled attempt behind the denial, with its original value or error.
   * Absent when the denial concerns an attempt that is still outstanding.
   */
  readonly priorOutcome: ClassifiedOutcome<unknown> | undefined

  constructor(
    reason: RepetitionDenialReason,
    options?: { readonly priorOutcome?: ClassifiedOutcome<unknown> | undefined },
  ) {
    super(`Repeating the operation would be unsafe (${reason})`)
    this.name = 'UnsafeRepetitionError'
    this.reason = reason
    this.priorOutcome = options?.priorOutcome
  }

  static {
    identify(this.prototype, UNSAFE_REPETITION_ERROR)
  }

  static override is(this: void, value: unknown): value is UnsafeRepetitionError {
    return hasIdentifier(value, UNSAFE_REPETITION_ERROR)
  }
}
