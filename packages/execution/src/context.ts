import type { CancellationScope } from '@resilience/cancellation'
import type { MonotonicInstant, TimeSource } from '@resilience/time'
import type { AttributeKey, Attributes } from './attributes.js'

export interface ExecutionRuntime {
  readonly time: TimeSource
  /** Uniform samples in [0, 1), compatible with schedule random sources. */
  readonly random: { next(): number }
  /** Supply a distinct opaque identity for each operation and attempt. */
  readonly generateId: () => symbol
}

export interface OperationInfo {
  readonly name: string | undefined
  readonly dependency: string | undefined
  readonly id: symbol
  readonly startedAt: MonotonicInstant
}

export interface AttemptInfo {
  readonly id: symbol
  readonly operationId: symbol
  readonly number: number
  readonly type: 'initial'
  readonly startedAt: MonotonicInstant
}

/** Shared operation metadata and branch-local attribute bindings. */
export interface ExecutionContext extends Pick<CancellationScope, 'signal' | 'deadline'> {
  readonly attributes: Attributes
  withAttribute<T>(key: AttributeKey<T>, value: T): ExecutionContext
  readonly runtime: ExecutionRuntime
  readonly operation: OperationInfo
}

export interface AttemptContext extends ExecutionContext {
  withAttribute<T>(key: AttributeKey<T>, value: T): AttemptContext
  readonly attempt: AttemptInfo
}
