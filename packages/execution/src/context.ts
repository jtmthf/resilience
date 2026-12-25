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
  readonly parentId?: symbol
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
