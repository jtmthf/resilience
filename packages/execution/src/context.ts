import type { ExecutionScope } from './scope.js'
import type { CancellationScope } from '@resilience/cancellation'
import type { MonotonicInstant, TimeSource } from '@resilience/time'
import type { AttributeKey, Attributes } from './attributes.js'
import type { OperationSemantics } from './repetition.js'
import type { OperationStorage } from './storage.js'
import type { LifecycleObserver, PolicyEventType, ReservedEventType } from './observation.js'

export interface ExecutionRuntime {
  readonly time: TimeSource
  /** Uniform samples in [0, 1), compatible with schedule random sources. */
  readonly random: { next(): number }
  /** Supply a distinct opaque identity for each operation, policy invocation and attempt. */
  readonly generateId: () => symbol
  /** Observes every execution that uses this runtime before pipeline and execution observers. */
  readonly observers?: readonly LifecycleObserver[] | undefined
}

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

// Keep declarations usable without the optional disposable library.
type Resource = SymbolConstructor extends {
  readonly dispose: infer Sync extends symbol
  readonly asyncDispose: infer Async extends symbol
}
  ? { [K in Sync]: () => void } | { [K in Async]: () => PromiseLike<void> }
  : never

export interface ExecutionResources {
  /** Register a disposable and return it. Async disposal takes precedence. */
  use<T extends Resource>(resource: T): T
  /** Run after attached work drains, in reverse registration order with use(). */
  defer(cleanup: () => void | PromiseLike<void>): void
  /** Interrupt live work on cancellation. Normal completion skips these callbacks. */
  onCancel(interrupt: (reason: unknown) => void): void
}

export interface PolicyContext extends ExecutionContext {
  withAttribute<T>(key: AttributeKey<T>, value: T): PolicyContext
  readonly policy: PolicyInfo
  /** Emits an explicitly disclosed policy event. Its payload factory runs only if interested. */
  emitEvent<const Type extends string, Payload>(
    type: Type extends ReservedEventType ? never : Type extends PolicyEventType ? Type : never,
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
