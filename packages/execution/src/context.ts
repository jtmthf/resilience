import type { CancellationScope } from '@resiliencejs/cancellation'
import type { TimeSource } from '@resiliencejs/time'
import type { AttributeKey, Attributes } from './attributes.js'
import type { AttemptInfo, OperationInfo, PolicyInfo } from './identity.js'
import type { LifecycleObserver, PolicyEventType } from './events.js'
import type { ExecutionResources } from './resources.js'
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

/**
 * Shared operation metadata and branch-local attribute bindings. Its members are created when
 * they are first read. Destructure the ones that work needs, because a spread copies none.
 */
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
