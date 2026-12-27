import type { CancellationSource } from '@resiliencejs/cancellation'
import type { Duration, MonotonicInstant, WallClockInstant } from '@resiliencejs/time'
import type { AttributeKey } from './attributes.js'
import type { Classification } from './classification.js'
import type {
  AttemptIdentity,
  AttemptType,
  CleanupIdentity,
  PolicyIdentity,
  PolicyInfo,
} from './identity.js'
import type { AttemptOutcome, OutcomeKind } from './outcome.js'
import type { RepetitionDenialReason } from './repetition.js'

/** The reserved prefix keeps policy events from impersonating kernel or diagnostic events. */
export type PolicyEventType = `policy.custom.${string}`

export interface EventMetadata {
  readonly operationId: symbol
  readonly parentOperationId?: symbol
  /** Present when the caller named the operation. */
  readonly operationName?: string
  /** Present when the caller declared the operation's dependency. */
  readonly dependency?: string
  /** Strictly increases within one operation, including when timestamps tie. */
  readonly sequence: number
  /** When the recorded transition occurred. */
  readonly at: MonotonicInstant
  /** Always present when an operation starts and opt-in for every other event. */
  readonly wallTime?: WallClockInstant
}

export interface Settlement {
  readonly outcome: OutcomeKind
  readonly classification: Classification
}

export interface SettlementError {
  readonly message?: string
  readonly stack?: string
}

export type ObservedAttributeKey = Pick<AttributeKey<unknown>, 'name'>

export interface ObservedAttribute {
  readonly key: ObservedAttributeKey
  readonly value: unknown
}

/** A classified duration summary. Sensitive fields are absent unless selected. */
export interface SettlementSummary extends Settlement {
  readonly duration: Duration
  readonly value?: unknown
  readonly error?: SettlementError
  readonly attributes?: readonly ObservedAttribute[]
}

export interface OperationStartedEvent extends EventMetadata {
  readonly type: 'operation.started'
  /** Relates the operation's monotonic timestamps to the external timeline. */
  readonly wallTime: WallClockInstant
}

/** Relates concurrent attempts and nested policies to the invocation that called them. */
export interface Caller {
  /** The policy invocation whose continuation led here. Absent at the outermost layer. */
  readonly parentPolicyId?: symbol
}

export interface PolicyCorrelation extends PolicyIdentity, Caller {
  /** The reason an enclosing policy gave for this call, such as a hedge. */
  readonly attemptType?: AttemptType
}

export interface PolicyEnteredEvent extends EventMetadata, PolicyCorrelation {
  readonly type: 'policy.entered'
}

export interface PolicyExitedEvent extends EventMetadata, PolicyCorrelation, SettlementSummary {
  readonly type: 'policy.exited'
}

export interface PolicyEvent<Type extends PolicyEventType = PolicyEventType, Payload = unknown>
  extends EventMetadata, PolicyCorrelation {
  readonly type: Type
  /** Explicitly disclosed by the policy. The event is only shallowly immutable. */
  readonly payload: Payload
}

/**
 * Published immediately before the work is invoked. If the attempt is cancelled
 * or expires during delivery, it settles without running the work.
 */
export interface AttemptStartedEvent extends EventMetadata, AttemptIdentity, Caller {
  readonly type: 'attempt.started'
}

/** Published exactly once for every attempt that started. */
export interface AttemptSettledEvent
  extends EventMetadata, AttemptIdentity, Caller, SettlementSummary {
  readonly type: 'attempt.settled'
  readonly outcome: AttemptOutcome<unknown>['kind']
  readonly late: boolean
}

/** The kernel refused to invoke the work again. No attempt identity exists. */
export interface RepetitionDeniedEvent extends EventMetadata, Caller {
  readonly type: 'repetition.denied'
  readonly reason: RepetitionDenialReason
  /** The type the refused attempt would have had. */
  readonly attemptType: AttemptType
}

export type ScopeIdentity =
  | { readonly scope: 'operation' }
  | ({ readonly scope: 'policy' } & PolicyIdentity)
  | ({ readonly scope: 'attempt' } & AttemptIdentity)

/**
 * An operation, policy invocation or attempt was asked to stop while still
 * running. Each scope the request reaches reports it once, descendants first.
 * Scopes that already ended or never opened report nothing. The reason is
 * application data, so it is omitted.
 */
export type ScopeCancelledEvent = EventMetadata &
  ScopeIdentity & {
    readonly type: 'scope.cancelled'
    readonly source: CancellationSource
  }

export type CleanupFailedEvent = EventMetadata &
  CleanupIdentity & {
    readonly type: 'cleanup.failed'
  }

export interface OperationQuiescentEvent extends EventMetadata {
  readonly type: 'operation.quiescent'
}

export interface OperationSettledEvent extends EventMetadata, SettlementSummary {
  readonly policy?: PolicyInfo
  readonly type: 'operation.settled'
}

/** An immutable transition record. Application data appears only when explicitly disclosed. */
export type LifecycleEvent =
  | CleanupFailedEvent
  | OperationStartedEvent
  | PolicyEnteredEvent
  | PolicyExitedEvent
  | PolicyEvent
  | AttemptStartedEvent
  | AttemptSettledEvent
  | RepetitionDeniedEvent
  | ScopeCancelledEvent
  | OperationSettledEvent
  | OperationQuiescentEvent

/**
 * A recipient of lifecycle events with no authority to control execution.
 * Exceptions and rejected promises are contained, and returned promises are
 * never awaited by the operation.
 */
export type LifecycleObserver<Event extends LifecycleEvent = LifecycleEvent> = {
  onEvent(event: Event): void
} & ([LifecycleEvent] extends [Event]
  ? { readonly types?: readonly Event['type'][] | undefined }
  : { readonly types: readonly Event['type'][] })
