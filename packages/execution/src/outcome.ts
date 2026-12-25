import type { PolicyInfo } from './context.js'
import type { RejectionError } from './errors.js'

interface OutcomeSource {
  /**
   * The policy invocation that supplied this outcome or failed unexpectedly.
   * Absent when a success or failure came from the work, or when the kernel
   * itself refused a call. The kernel records it, replacing any earlier value.
   */
  readonly policy?: PolicyInfo
}

interface Success<T> extends OutcomeSource {
  readonly kind: 'success'
  readonly value: T
}

interface Failure extends OutcomeSource {
  readonly kind: 'failure'
  readonly error: unknown
}

interface Rejected extends OutcomeSource {
  readonly kind: 'rejected'
  readonly error: RejectionError
}

/** What a layer of the pipeline returned, threw or refused. */
export type Outcome<T> = Success<T> | Failure | Rejected

export type OutcomeKind = Outcome<unknown>['kind']

/** How work itself can end, since only policies and the kernel can reject. */
export type AttemptOutcome<T> = Success<T> | Failure

/** Supplies a value in place of a downstream result, such as a cache hit. */
export function success<T>(value: T): Success<T> {
  return { kind: 'success', value }
}

/** Supplies a failure, preserving the original error. */
export function failure(error: unknown): Failure {
  return { kind: 'failure', error }
}

/** Refuses the operation for the reason the error gives. */
export function rejected(error: RejectionError): Rejected {
  return { kind: 'rejected', error }
}
