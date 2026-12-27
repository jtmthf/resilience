import type { ClassifiedOutcome } from './classification.js'
import { RejectionError, hasIdentifier, identify } from './rejection.js'
import type { RepetitionDenialReason } from './repetition.js'

const UNSAFE_REPETITION_ERROR = Symbol.for('@resiliencejs/UnsafeRepetitionError')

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
