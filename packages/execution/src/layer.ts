import type { CancellationScope } from '@resilience/cancellation'
import type { AttemptDelivery, AttemptHistory } from './attempts.js'
import type { Attributes } from './attributes.js'
import type { OperationClassification } from './classifier.js'
import type { ExecutionRuntime, PolicyContext } from './context.js'
import type { AttemptType, OperationInfo } from './identity.js'
import type { LifecyclePublisher } from './observation.js'
import type { OpenScope, OperationScopes } from './operation-scopes.js'
import type { Outcome } from './outcome.js'
import type { Continuation, Policy } from './policy.js'

/** What every layer of one operation shares. */
export interface OperationServices {
  readonly operation: OperationInfo
  readonly runtime: ExecutionRuntime
  readonly publisher: LifecyclePublisher | undefined
  readonly scopes: OperationScopes
  readonly history: AttemptHistory<unknown>
  readonly classifications: OperationClassification
}

/** A policy invocation, as the layers below it see it. */
export interface ParentPolicy {
  readonly id: symbol
  readonly openScope: OpenScope
}

/** One call from a policy, or from the operation itself, to the layer below it. */
export interface LayerCall {
  /** The policy invocation that made this call, if any. */
  readonly parentPolicy?: ParentPolicy | undefined
  /** Bounds this call. It can end before that policy's scope does. */
  readonly cancellation: CancellationScope
  readonly attributes: Attributes
  readonly attemptType?: AttemptType | undefined
  /** Tracks the results that the nearest interruptible call would give up, if one encloses this. */
  readonly delivery: AttemptDelivery<unknown> | undefined
  /** Whether every enclosing policy invocation is still running. */
  readonly isOpen: () => boolean
}

// The tuple check in compose establishes compatibility at each position.
// Invoking a policy needs only the common calling convention.
export interface RuntimePolicy extends Pick<
  Policy,
  'name' | 'instance' | 'requiresSemantics' | 'suppliesValue'
> {
  readonly transform?: boolean
  wrap(context: PolicyContext, next: Continuation<unknown>): Promise<Outcome<unknown>>
}

/** The policies and work downstream of one position in a pipeline. */
export interface Layer {
  readonly run: (call: LayerCall) => Promise<Outcome<unknown>>
  /** Whether a policy within it can change or replace the values of the work. */
  readonly canReplaceValues: boolean
}
