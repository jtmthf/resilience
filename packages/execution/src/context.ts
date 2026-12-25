import type { MonotonicInstant, TimeSource } from '@resilience/time'
import type { AttributeKey, Attributes } from './attributes.js'
import type { OperationStorage } from './storage.js'

export interface ExecutionRuntime {
  readonly time: TimeSource
  /** Uniform samples in [0, 1), compatible with schedule random sources. */
  readonly random: { next(): number }
  /** Supply a distinct opaque identity for each operation, policy invocation and attempt. */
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

/** One entry into a policy during a logical operation. */
export interface PolicyInfo {
  readonly id: symbol
  readonly name: string
  readonly instance: string | undefined
}

/** Shared operation metadata and branch-local attribute bindings. */
export interface ExecutionContext {
  readonly attributes: Attributes
  withAttribute<T>(key: AttributeKey<T>, value: T): ExecutionContext
  readonly runtime: ExecutionRuntime
  readonly operation: OperationInfo
}

export interface AttemptContext extends ExecutionContext {
  withAttribute<T>(key: AttributeKey<T>, value: T): AttemptContext
  readonly attempt: AttemptInfo
}

export interface PolicyContext extends ExecutionContext {
  withAttribute<T>(key: AttributeKey<T>, value: T): PolicyContext
  readonly policy: PolicyInfo
  /** Mutable state shared by every policy invocation in this operation. */
  readonly storage: OperationStorage
}

type AttributeBindings<Fields> = Fields & {
  readonly attributes: Attributes
  withAttribute<T>(key: AttributeKey<T>, value: T): AttributeBindings<Fields>
}

/** Adds attributes to fields that every derived context shares. */
export function bindAttributes<Fields extends object>(
  fields: Fields,
  attributes: Attributes,
): AttributeBindings<Fields> {
  const context = {
    ...fields,
    attributes,
    withAttribute<T>(key: AttributeKey<T>, value: T): AttributeBindings<Fields> {
      return bindAttributes(fields, attributes.with(key, value))
    },
  }
  Object.freeze(context)
  return context
}
