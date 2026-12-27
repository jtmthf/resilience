import type { MonotonicInstant } from '@resiliencejs/time'
import type { OperationSemantics } from './semantics.js'

export interface OperationInfo {
  readonly parentId?: symbol
  readonly name: string | undefined
  readonly dependency: string | undefined
  /** Shared by every attempt. Undeclared operations are non-idempotent. */
  readonly semantics: OperationSemantics
  readonly id: symbol
  /**
   * When the operation began. The kernel skips this reading of the system clock if nothing
   * should ask for it: the work declares no parameters, and no observer, classifier or custom
   * policy could. Work that reaches its context anyway, through `arguments` or a rest or
   * default parameter, then gets the time at which it first reads this.
   */
  readonly startedAt: MonotonicInstant
}

/**
 * The reason for invoking an attempt. A policy can declare its own. The type is
 * descriptive and never affects whether an attempt is safe.
 */
export type AttemptType = 'initial' | 'retry' | 'repeat' | 'hedge' | (string & Record<never, never>)

export interface AttemptInfo {
  readonly id: symbol
  readonly operationId: symbol
  /** One-based position in start order. Never reused. */
  readonly number: number
  readonly type: AttemptType
  /** When the attempt began, read under the same condition as that of its operation. */
  readonly startedAt: MonotonicInstant
}

/** One entry into a policy during a logical operation. */
export interface PolicyInfo {
  readonly id: symbol
  readonly name: string
  readonly instance: string | undefined
}

export interface AttemptIdentity {
  readonly attemptId: symbol
  readonly attemptNumber: number
  readonly attemptType: AttemptType
}

export interface PolicyIdentity {
  readonly policyId: symbol
  readonly policyName: string
  readonly policyInstance?: string
}

export type CleanupIdentity = AttemptIdentity | { readonly policyId: symbol }

/** What owns a scope below the operation. Tagged here so the public infos stay unmarked. */
export type ScopeSubject =
  | { readonly kind: 'attempt'; readonly info: AttemptInfo }
  | { readonly kind: 'policy'; readonly info: PolicyInfo }

export function identifyAttempt(attempt: AttemptInfo): AttemptIdentity {
  return { attemptId: attempt.id, attemptNumber: attempt.number, attemptType: attempt.type }
}

export function identifyPolicy(policy: PolicyInfo): PolicyIdentity {
  return {
    policyId: policy.id,
    policyName: policy.name,
    ...(policy.instance === undefined ? {} : { policyInstance: policy.instance }),
  }
}

export function identifyCleanup(subject: ScopeSubject): CleanupIdentity {
  return subject.kind === 'attempt' ? identifyAttempt(subject.info) : { policyId: subject.info.id }
}

/**
 * An ID for something new, or undefined to create a symbol once something reads it. Only a
 * custom generator can tell when it is called.
 */
export function createId({
  generateId,
}: {
  readonly generateId: () => symbol
}): symbol | undefined {
  return generateId === Symbol ? undefined : generateId()
}
