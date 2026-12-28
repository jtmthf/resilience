import { DeadlineExceededError } from '@resiliencejs/cancellation'
import type { ClassifiedOutcome } from './classification.js'
import type { Outcome } from './outcome.js'
import { RejectionError, hasIdentifier, identify } from './rejection.js'
import type { RepetitionDenialReason } from './repetition.js'

const UNSAFE_REPETITION_ERROR = Symbol.for('@resiliencejs/UnsafeRepetitionError')
const REPETITION_TIMEOUT_ERROR = Symbol.for('@resiliencejs/RepetitionTimeoutError')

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

/**
 * The error of a timeout that ended a retry or poll after at least one of its calls had
 * completed. Without a completed call, the error is the {@link DeadlineExceededError} that
 * aborted the signal.
 */
export class RepetitionTimeoutError extends DeadlineExceededError {
  /**
   * The latest outcome that the outermost such retry or poll received in time. The message
   * omits it because it can hold application data.
   */
  readonly lastOutcome: Outcome<unknown>

  /** The error of an unsuccessful last outcome becomes the `cause`. */
  constructor({ lastOutcome }: { readonly lastOutcome: Outcome<unknown> }) {
    super(
      'The deadline was exceeded before the repeated calls succeeded',
      lastOutcome.kind === 'success' ? undefined : { cause: lastOutcome.error },
    )
    this.name = 'RepetitionTimeoutError'
    this.lastOutcome = lastOutcome
  }

  static {
    identify(this.prototype, REPETITION_TIMEOUT_ERROR)
  }

  static override is(this: void, value: unknown): value is RepetitionTimeoutError {
    return hasIdentifier(value, REPETITION_TIMEOUT_ERROR)
  }
}
