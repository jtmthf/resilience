import type { PolicyInfo } from './identity.js'
import type { RejectionError } from './rejection.js'

interface OutcomeSource {
  /**
   * The policy invocation that supplied this outcome or failed unexpectedly.
   * Absent when a success or failure came from the work, or when the kernel
   * itself refused, cancelled or timed out a call. The kernel records it,
   * replacing any earlier value.
   */
  readonly policy?: PolicyInfo
}

interface Success<T> extends OutcomeSource {
  readonly kind: 'success'
  readonly value: T
}

/** How a failure entered the pipeline. */
export type FailureSource = 'application' | 'policy' | 'policy-exception'

interface FailureDetails {
  readonly kind: 'failure'
  readonly error: unknown
}

interface ApplicationFailure extends FailureDetails {
  readonly failureSource: 'application'
  readonly policy?: never
}

interface PolicyFailure extends FailureDetails, OutcomeSource {
  readonly failureSource: 'policy'
}

interface PolicyException extends FailureDetails {
  readonly failureSource: 'policy-exception'
  readonly policy: PolicyInfo
}

type Failure = ApplicationFailure | PolicyFailure | PolicyException

interface Rejected extends OutcomeSource {
  readonly kind: 'rejected'
  readonly error: RejectionError
}

/**
 * Cancellation or an enforced deadline ended the wait. The error is the original reason, except
 * that a timeout which ended a retry or poll can have a `RepetitionTimeoutError` instead.
 */
export interface Interrupted extends OutcomeSource {
  readonly kind: 'cancelled' | 'timeout'
  readonly error: unknown
}

/** How a layer of the pipeline ended. */
export type Outcome<T> = Success<T> | Failure | Rejected | Interrupted

export type OutcomeKind = Outcome<unknown>['kind']

/** How a physical attempt can end. A rejected call never becomes an attempt. */
export type AttemptOutcome<T> = Success<T> | ApplicationFailure | Interrupted

/** How work that was called can end. Nothing about it came from a policy, so none is recorded. */
export type WorkOutcome = Success<unknown> | ApplicationFailure

/** Supplies a value in place of a downstream result, such as a cache hit. */
export function success<T>(value: T): Success<T> {
  return { kind: 'success', value }
}

/** Supplies a failure, preserving the original error. */
export function failure(error: unknown): PolicyFailure {
  return { kind: 'failure', failureSource: 'policy', error }
}

/** Records what the work itself threw or rejected with. */
export function applicationFailure(error: unknown): ApplicationFailure {
  return { kind: 'failure', failureSource: 'application', error }
}

/** Refuses the operation for the reason the error gives. */
export function rejected(error: RejectionError): Rejected {
  return { kind: 'rejected', error }
}
