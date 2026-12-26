import type { MonotonicInstant } from '@resilience/time'
import type { OperationSemantics } from './semantics.js'

export interface OperationInfo {
  readonly parentId?: symbol
  readonly name: string | undefined
  readonly dependency: string | undefined
  /** Shared by every attempt. Undeclared operations are non-idempotent. */
  readonly semantics: OperationSemantics
  readonly id: symbol
  readonly startedAt: MonotonicInstant
}

/**
 * The reason for invoking an attempt. A policy can declare its own. The type is
 * descriptive and never affects whether an attempt is safe.
 */
export type AttemptType = 'initial' | 'retry' | 'hedge' | (string & Record<never, never>)

export interface AttemptInfo {
  readonly id: symbol
  readonly operationId: symbol
  /** One-based position in start order. Never reused. */
  readonly number: number
  readonly type: AttemptType
  readonly startedAt: MonotonicInstant
}

/** One entry into a policy during a logical operation. */
export interface PolicyInfo {
  readonly id: symbol
  readonly name: string
  readonly instance: string | undefined
}
