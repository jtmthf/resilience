import type { CancellationScope } from '@resilience/cancellation'
import type { TimeSource } from '@resilience/time'
import type { AttributeKey, Attributes } from './attributes.js'
import type { AttemptInfo, OperationInfo, PolicyInfo } from './identity.js'
import type { LifecycleObserver, PolicyEventType } from './observation.js'
import type { ExecutionResources } from './resources.js'
import type { ExecutionScope } from './scope.js'
import type { OperationStorage } from './storage.js'

export interface ExecutionRuntime {
  readonly time: TimeSource
  /** Uniform samples in [0, 1), compatible with schedule random sources. */
  readonly random: { next(): number }
  /** Supply a distinct opaque identity for each operation, policy invocation and attempt. */
  readonly generateId: () => symbol
  /** Observes every execution that uses this runtime before pipeline and execution observers. */
  readonly observers?: readonly LifecycleObserver[] | undefined
}

/** Shared operation metadata and branch-local attribute bindings. */
export interface ExecutionContext
  extends ExecutionResources, Pick<CancellationScope, 'signal' | 'deadline'> {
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
  /** Emits an explicitly disclosed policy event. Its payload factory runs only if interested. */
  emitEvent<const Type extends string, Payload>(
    type: Type extends PolicyEventType ? Type : never,
    payload: () => Payload,
  ): void
  /** Mutable state shared by every policy invocation in this operation. */
  readonly storage: OperationStorage
}

type BoundContext<Fields> = Fields &
  ExecutionResources &
  Pick<CancellationScope, 'signal' | 'deadline'> & {
    readonly attributes: Attributes
    withAttribute<T>(key: AttributeKey<T>, value: T): BoundContext<Fields>
  }

const scopes = new WeakMap<object, ExecutionScope>()

/** Returns the scope of a context this package created, so that children can attach to it. */
export function scopeOf(context: ExecutionContext): ExecutionScope | undefined {
  return scopes.get(context)
}

interface ContextSource<Fields> {
  /** The fields that every derived context shares. */
  readonly fields: Fields
  readonly scope: ExecutionScope
}

export function createContext<Fields extends object>(
  source: ContextSource<Fields>,
  attributes: Attributes,
): BoundContext<Fields> {
  const { fields, scope } = source
  const context = {
    ...fields,
    ...scope.resources,
    signal: scope.cancellation.signal,
    deadline: scope.cancellation.deadline,
    attributes,
    withAttribute<T>(key: AttributeKey<T>, value: T): BoundContext<Fields> {
      return createContext(source, attributes.with(key, value))
    },
  }
  Object.freeze(context)
  scopes.set(context, scope)
  return context
}
