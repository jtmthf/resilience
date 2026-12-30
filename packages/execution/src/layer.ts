import type { CancellationScope } from '@resiliencejs/cancellation'
import type { AttemptDelivery, AttemptHistory } from './attempts.js'
import type { Attributes } from './attributes.js'
import type { OperationClassification } from './classifier.js'
import type { ExecutionRuntime, PolicyContext } from './context.js'
import type { Extent } from './extent.js'
import type { AttemptInfo, AttemptType, OperationInfo, PolicyInfo } from './identity.js'
import type { LastOutcomes } from './last-outcomes.js'
import type { LifecyclePublisher } from './observation.js'
import type { Outcome, WorkOutcome } from './outcome.js'
import type { Continuation, Policy } from './policy.js'
import type { Repetition } from './reaction.js'
import type { ExecutionScope, ScopeServices } from './scope.js'
import type { Settling } from './settling.js'
import type { OperationStorage } from './storage.js'
import type { Reading } from './reading.js'
import type { Work } from './work.js'

/** What every layer of one operation shares. */
export interface OperationServices extends ScopeServices {
  readonly work: Work<unknown>
  readonly operation: OperationInfo
  readonly runtime: ExecutionRuntime
  readonly publisher: LifecyclePublisher | undefined
  readonly history: AttemptHistory<unknown>
  readonly classifications: OperationClassification
  readonly storage: OperationStorage
  readonly lastOutcomes: LastOutcomes
  /** The calls that the policy next to the work made before the operation existed. */
  readonly priorRepetition: Repetition | undefined
  /** The limit that the work began under, if the attempt that joins can still be interrupted. */
  readonly priorLimit: PriorLimit | undefined
  /** Call before a policy continues again, after which time may have passed since the start. */
  continuedAgain(): void
  /** When an attempt that starts now did so, or undefined if nothing should ask. */
  readStart(): Reading | undefined
  rootOpened(scope: OperationScope): void
  policyFailed(policy: PolicyInfo, error: unknown): void
}

export type OperationScope = ExecutionScope<OperationServices>

export interface AttemptScope extends OperationScope {
  readonly attempt: AttemptInfo
}

/** The policy invocation that made a call, as the layers below it see it. */
export interface CallingPolicy extends OperationScope {
  readonly policy: PolicyInfo
  /** Whether this and every enclosing policy invocation is still running. */
  readonly isOpen: boolean
}

/** One call from a policy, or from the operation itself, to the layer below it. */
export interface LayerCall {
  readonly services: OperationServices
  /** The policy invocation that made this call, if any. */
  readonly caller: CallingPolicy | undefined
  /** Bounds this call. It can end before the caller's scope does. */
  readonly extent: Extent
  /** Whether the kernel just found the extent active, so that its clock need not be read again. */
  readonly isActive?: boolean
  readonly attributes: Attributes
  readonly attemptType: AttemptType | undefined
  /** Tracks the results that the nearest interruptible call would give up, if one encloses this. */
  readonly delivery: AttemptDelivery<unknown> | undefined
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

/**
 * Continues with a layer's outcome. Passing this inward, rather than returning a promise
 * outward, lets one promise carry an outcome through every layer. It must not throw for an
 * unsuccessful outcome, because the layers below would see a failure of their own.
 */
export type Complete<Result> = (outcome: Outcome<unknown>) => Settling<Result>

interface Joined {
  readonly attempt: AttemptScope
}

/**
 * An attempt whose work was invoked before the layers around it were entered. Settling it records
 * how the work finished and continues with those layers, whose result goes to `receiver`.
 */
export type JoinedAttempt<Result> =
  | (Joined & {
      readonly receiver: 'caller'
      readonly settle: (outcome: WorkOutcome) => Settling<Result>
    })
  | (Joined & {
      /** The {@link PriorLimit} that the work began under, which settles the caller itself. */
      readonly receiver: 'limit'
      readonly settle: (outcome: WorkOutcome) => void
    })

/**
 * A limit that already applies to running work. It settles the caller itself, because an
 * interruption can come before the work finishes.
 */
export interface PriorLimit {
  readonly scope: CancellationScope
  readonly resolve: (result: unknown) => void
  readonly reject: (error: unknown) => void
}

/** The policies and work downstream of one position in a pipeline. */
export interface Layer {
  readonly run: <Result>(call: LayerCall, complete: Complete<Result>) => Settling<Result>
  /**
   * Enters the layers for a first attempt whose work is already running, and returns that
   * attempt. Only the policy next to the work may limit its call, by the limit that the work
   * began with.
   */
  readonly join: <Result>(call: LayerCall, complete: Complete<Result>) => JoinedAttempt<Result>
  /** Whether this is the innermost layer, which makes one attempt for each call. */
  readonly isAttempt?: boolean
  /** Whether a policy within it can change or replace the values of the work. */
  readonly canReplaceValues: boolean
}
