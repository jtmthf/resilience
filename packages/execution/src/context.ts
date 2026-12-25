import type { CancellationScope } from '@resilience/cancellation'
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

export interface PolicyContext extends ExecutionContext {
  withAttribute<T>(key: AttributeKey<T>, value: T): PolicyContext
  readonly policy: PolicyInfo
  /** Mutable state shared by every policy invocation in this operation. */
  readonly storage: OperationStorage
}

type BoundContext<Fields> = Fields &
  Pick<CancellationScope, 'signal' | 'deadline'> & {
    readonly attributes: Attributes
    withAttribute<T>(key: AttributeKey<T>, value: T): BoundContext<Fields>
  }

const scopes = new WeakMap<object, CancellationScope>()

/** Returns the scope of a context this package created, so that children can attach to it. */
export function scopeOf(context: ExecutionContext): CancellationScope | undefined {
  return scopes.get(context)
}

interface ContextSource<Fields> {
  /** The fields that every derived context shares. */
  readonly fields: Fields
  readonly scope: CancellationScope
}

export function createContext<Fields extends object>(
  source: ContextSource<Fields>,
  attributes: Attributes,
): BoundContext<Fields> {
  const { fields, scope } = source
  const context = {
    ...fields,
    signal: scope.signal,
    deadline: scope.deadline,
    attributes,
    withAttribute<T>(key: AttributeKey<T>, value: T): BoundContext<Fields> {
      return createContext(source, attributes.with(key, value))
    },
  }
  Object.freeze(context)
  scopes.set(context, scope)
  return context
}
