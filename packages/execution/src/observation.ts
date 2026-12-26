import type { CancellationSource } from '@resilience/cancellation'
import type { Clock, Duration, MonotonicInstant, WallClockInstant } from '@resilience/time'
import type { Classification, ClassifierFailedDiagnostic } from './classification.js'
import type { AttributeKey, Attributes } from './attributes.js'
import type { AttemptInfo, AttemptType, OperationInfo, PolicyInfo } from './identity.js'
import type { AttemptOutcome, Outcome, OutcomeKind } from './outcome.js'
import type { RepetitionDenialReason } from './repetition.js'

/** The reserved prefix keeps policy events from impersonating kernel or diagnostic events. */
export type PolicyEventType = `policy.custom.${string}`

interface EventMetadata {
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

interface AttemptIdentity {
  readonly attemptId: symbol
  readonly attemptNumber: number
  readonly attemptType: AttemptType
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

export interface SettlementProjectionOptions {
  /** Include successful application values, including an explicit undefined value. */
  readonly value?: boolean | undefined
  /** Include best-effort copies of error messages and stacks, never the original error. */
  readonly error?: boolean | undefined
  /** Include exactly these attribute bindings, in this order. */
  readonly attributes?: readonly ObservedAttributeKey[] | undefined
}

/** A classified duration summary. Sensitive fields are absent unless selected. */
export interface SettlementSummary extends Settlement {
  readonly duration: Duration
  readonly value?: unknown
  readonly error?: SettlementError
  readonly attributes?: readonly ObservedAttribute[]
}

interface SettlementSource<Result extends Outcome<unknown> = Outcome<unknown>> {
  readonly outcome: Result
  readonly classification: Classification
  readonly attributes: Attributes
}

interface PolicyEventEmission {
  readonly invocation: PolicyInvocation
  /** Whether the invocation has returned, after which it can no longer emit. */
  readonly isClosed: boolean
  readonly type: string
  readonly payload: () => unknown
}

export interface OperationStartedEvent extends EventMetadata {
  readonly type: 'operation.started'
  /** Relates the operation's monotonic timestamps to the external timeline. */
  readonly wallTime: WallClockInstant
}

/** Relates concurrent attempts and nested policies to the invocation that called them. */
interface Caller {
  /** The policy invocation whose continuation led here. Absent at the outermost layer. */
  readonly parentPolicyId?: symbol
}

/** What the kernel knows about a policy invocation beyond its public identity. */
export interface PolicyInvocation extends Caller {
  readonly policy: PolicyInfo
  readonly attemptType?: AttemptType | undefined
}

interface PolicyCorrelation extends PolicyIdentity, Caller {
  /** The reason an enclosing policy gave for this call, such as a hedge. */
  readonly attemptType?: AttemptType
}

export interface PolicyIdentity {
  readonly policyId: symbol
  readonly policyName: string
  readonly policyInstance?: string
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

type ScopeIdentity =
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

type CleanupIdentity = AttemptIdentity | { readonly policyId: symbol }
export type CleanupFailedEvent = EventMetadata &
  CleanupIdentity & {
    readonly type: 'cleanup.failed'
  }

export type CleanupDiagnostic = CleanupIdentity & {
  readonly type: 'cleanup.failed'
  readonly operationId: symbol
  readonly error: unknown
}

export type PolicyFailedDiagnostic = PolicyIdentity & {
  readonly type: 'policy.failed'
  readonly operationId: symbol
  readonly error: unknown
}

export interface ObserverFailedDiagnostic {
  readonly type: 'observer.failed'
  readonly operationId: symbol
  readonly eventType: LifecycleEvent['type']
  readonly error: unknown
}

export type PolicyEventFailedDiagnostic = PolicyIdentity & {
  readonly type: 'policy.event.failed'
  readonly operationId: symbol
  readonly eventType: string
  readonly error: unknown
}

export type ExecutionDiagnostic =
  | CleanupDiagnostic
  | ClassifierFailedDiagnostic
  | ObserverFailedDiagnostic
  | PolicyEventFailedDiagnostic
  | PolicyFailedDiagnostic
export type ExecutionDiagnosticHandler = (diagnostic: ExecutionDiagnostic) => void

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

export interface ObservationOptions {
  /** Receives instrumentation failures without changing the execution outcome. */
  readonly onDiagnostic?: ExecutionDiagnosticHandler | undefined
  /** Receive selected events synchronously, in subscription order. */
  readonly observers?: readonly LifecycleObserver[] | undefined
  /** Reads the wall clock for every interested event rather than only when an operation starts. */
  readonly wallTimeOnEveryEvent?: boolean | undefined
  /** Selects sensitive fields to add to settlement summaries. Everything is omitted by default. */
  readonly settlement?: SettlementProjectionOptions | undefined
}

type EventByType = { readonly [Event in LifecycleEvent as Event['type']]: Event }

/**
 * Accepts only the event that belongs to the given type. Every custom policy type
 * maps to the same event, so the exact type is also required of the event itself.
 */
export type PublishEvent = <Type extends keyof EventByType>(
  type: Type,
  createEvent: () => (EventByType[Type] & { readonly type: NoInfer<Type> }) | undefined,
) => void

/** What owns a scope below the operation. Tagged here so the public infos stay unmarked. */
export type ScopeSubject =
  | { readonly kind: 'attempt'; readonly info: AttemptInfo }
  | { readonly kind: 'policy'; readonly info: PolicyInfo }

/** Publishes the transitions of one operation. Call each method after committing its transition. */
export interface LifecyclePublisher {
  cleanupFailed(subject: ScopeSubject): void
  operationStarted(): void
  /** Whether an observer is running, so a new event waits until the current stack unwinds. */
  readonly isDelivering: boolean
  policyEntered(invocation: PolicyInvocation): void
  policyExited(invocation: PolicyInvocation, summary: () => SettlementSource): void
  policyEvent(emission: PolicyEventEmission): void
  attemptStarted(attempt: AttemptInfo, caller: Caller): void
  attemptSettled(
    attempt: AttemptInfo,
    result: SettlementSource<AttemptOutcome<unknown>> & Caller & { readonly late: boolean },
  ): void
  repetitionDenied(
    denial: Pick<RepetitionDeniedEvent, 'reason' | 'attemptType' | 'parentPolicyId'>,
  ): void
  /** Omit the subject for the scope of the operation itself. */
  scopeCancelled(source: CancellationSource, subject?: ScopeSubject): void
  operationQuiescent(): void
  operationSettled(summary: SettlementSource): void
}

/** Returns undefined without observers or diagnostics so callers skip all event-only work. */
export function createLifecyclePublisher(
  operation: OperationInfo,
  options: ObservationOptions & { readonly clock: Clock },
): LifecyclePublisher | undefined {
  const { clock, wallTimeOnEveryEvent = false } = options
  const observers = [...(options.observers ?? [])]
  if (observers.length === 0 && options.onDiagnostic === undefined) return undefined
  const identity = {
    operationId: operation.id,
    ...(operation.parentId === undefined ? {} : { parentOperationId: operation.parentId }),
    ...(operation.name === undefined ? {} : { operationName: operation.name }),
    ...(operation.dependency === undefined ? {} : { dependency: operation.dependency }),
  }
  let sequence = 0
  let delivering = false
  let deliveryIndex = 0
  const deliveries: { event: LifecycleEvent; observers: LifecycleObserver[] }[] = []
  const policyStarts = new WeakMap<PolicyInvocation, MonotonicInstant>()

  function nextMetadata(at: MonotonicInstant): EventMetadata {
    sequence += 1
    return { ...identity, sequence, at }
  }

  function nextMetadataWithOptionalWallTime(at: MonotonicInstant): EventMetadata {
    return { ...nextMetadata(at), ...(wallTimeOnEveryEvent ? { wallTime: clock.wallNow() } : {}) }
  }

  function settlement<Result extends Outcome<unknown>>({
    startedAt,
    outcome,
    attributes,
  }: {
    startedAt: MonotonicInstant
    outcome: Result
    attributes: Attributes
  }): EventMetadata &
    Omit<SettlementSummary, 'classification' | 'outcome'> & { readonly outcome: Result['kind'] } {
    const at = clock.monotonicNow()
    return {
      ...nextMetadataWithOptionalWallTime(at),
      duration: at.since(startedAt),
      outcome: outcome.kind,
      ...projectSettlement({ outcome, attributes, projection: options.settlement }),
    }
  }

  function reportObserverFailure(eventType: LifecycleEvent['type'], error: unknown): void {
    safely(() =>
      options.onDiagnostic?.({
        type: 'observer.failed',
        operationId: operation.id,
        eventType,
        error,
      }),
    )
  }

  function interestedObservers(type: LifecycleEvent['type']): LifecycleObserver[] {
    return observers.filter((observer) => {
      try {
        return observer.types === undefined || observer.types.includes(type)
      } catch (error) {
        reportObserverFailure(type, error)
        return false
      }
    })
  }

  const publish: PublishEvent = (type, createEvent) => {
    const interested = interestedObservers(type)
    if (interested.length === 0) return
    let event: LifecycleEvent
    try {
      const created: LifecycleEvent | undefined = createEvent()
      if (created === undefined) return
      event = Object.freeze(created)
    } catch {
      // A failed event-only projection loses this event, never the outcome.
      return
    }
    deliveries.push({ event, observers: interested })
    if (delivering) return
    delivering = true
    try {
      while (deliveryIndex < deliveries.length) {
        const delivery = deliveries[deliveryIndex++]
        if (delivery === undefined) break
        for (const observer of delivery.observers) {
          deliver({
            observer,
            event: delivery.event,
            onFailure: (error) => reportObserverFailure(delivery.event.type, error),
          })
        }
      }
    } finally {
      deliveries.length = 0
      deliveryIndex = 0
      delivering = false
    }
  }

  return {
    get isDelivering(): boolean {
      return delivering
    },
    cleanupFailed: (subject) =>
      publish('cleanup.failed', () => ({
        type: 'cleanup.failed',
        ...nextMetadataWithOptionalWallTime(clock.monotonicNow()),
        ...identifyCleanup(subject),
      })),
    operationStarted: () =>
      publish('operation.started', () => ({
        type: 'operation.started',
        ...nextMetadata(operation.startedAt),
        wallTime: clock.wallNow(),
      })),
    policyEntered: (invocation): void => {
      const exits = interestedObservers('policy.exited')
      const entries = interestedObservers('policy.entered')
      if (exits.length === 0 && entries.length === 0) return
      let at: MonotonicInstant
      try {
        at = clock.monotonicNow()
      } catch {
        return
      }
      if (exits.length !== 0) policyStarts.set(invocation, at)
      publish('policy.entered', () => ({
        type: 'policy.entered',
        ...nextMetadataWithOptionalWallTime(at),
        ...correlatePolicy(invocation),
      }))
    },
    policyExited: (invocation, summary): void => {
      const startedAt = policyStarts.get(invocation)
      if (startedAt === undefined) return
      policyStarts.delete(invocation)
      publish('policy.exited', () => {
        const { outcome, classification, attributes } = summary()
        return {
          type: 'policy.exited',
          ...settlement({ startedAt, outcome, attributes }),
          ...correlatePolicy(invocation),
          classification,
        }
      })
    },
    policyEvent: ({ invocation, isClosed, type, payload }): void => {
      const onFailure = (error: unknown): void => {
        safely(() =>
          options.onDiagnostic?.({
            type: 'policy.event.failed',
            operationId: operation.id,
            ...identifyPolicy(invocation.policy),
            eventType: type,
            error,
          }),
        )
      }
      if (isClosed) {
        onFailure(new Error('A policy cannot emit events after it returns'))
        return
      }
      if (!isPolicyEventType(type)) {
        onFailure(new TypeError('Policy events must use a nonempty policy.custom.* type'))
        return
      }
      publish(type, () => {
        let disclosed: unknown
        try {
          disclosed = payload()
        } catch (error) {
          onFailure(error)
          return undefined
        }
        return {
          type,
          ...nextMetadataWithOptionalWallTime(clock.monotonicNow()),
          ...correlatePolicy(invocation),
          payload: disclosed,
        }
      })
    },
    attemptStarted: (attempt, { parentPolicyId }) =>
      publish('attempt.started', () => ({
        type: 'attempt.started',
        ...nextMetadataWithOptionalWallTime(attempt.startedAt),
        ...identifyAttempt(attempt),
        ...identifyCaller(parentPolicyId),
      })),
    attemptSettled: (attempt, { outcome, late, classification, attributes, parentPolicyId }) =>
      publish('attempt.settled', () => ({
        type: 'attempt.settled',
        late,
        ...settlement({ startedAt: attempt.startedAt, outcome, attributes }),
        ...identifyAttempt(attempt),
        ...identifyCaller(parentPolicyId),
        classification,
      })),
    repetitionDenied: ({ reason, attemptType, parentPolicyId }) =>
      publish('repetition.denied', () => ({
        type: 'repetition.denied',
        ...nextMetadataWithOptionalWallTime(clock.monotonicNow()),
        reason,
        attemptType,
        ...identifyCaller(parentPolicyId),
      })),
    scopeCancelled: (source, subject) =>
      publish('scope.cancelled', () => ({
        type: 'scope.cancelled',
        ...nextMetadataWithOptionalWallTime(clock.monotonicNow()),
        source,
        ...identifyScope(subject),
      })),
    operationQuiescent: () =>
      publish('operation.quiescent', () => ({
        type: 'operation.quiescent',
        ...nextMetadataWithOptionalWallTime(clock.monotonicNow()),
      })),
    operationSettled: ({ outcome, classification, attributes }) =>
      publish('operation.settled', () => ({
        type: 'operation.settled',
        ...settlement({ startedAt: operation.startedAt, outcome, attributes }),
        classification,
        ...(outcome.policy ? { policy: outcome.policy } : {}),
      })),
  }
}

function projectSettlement({
  outcome,
  attributes,
  projection,
}: {
  outcome: Outcome<unknown>
  attributes: Attributes
  projection: SettlementProjectionOptions | undefined
}): Partial<SettlementSummary> {
  if (projection === undefined) return {}
  return {
    ...(projection.value === true && outcome.kind === 'success' ? { value: outcome.value } : {}),
    ...(projection.error === true && outcome.kind !== 'success'
      ? { error: copySettlementError(outcome.error) }
      : {}),
    ...(projection.attributes === undefined
      ? {}
      : {
          attributes: Object.freeze(
            projection.attributes.map((key) => Object.freeze({ key, value: attributes.get(key) })),
          ),
        }),
  }
}

function copySettlementError(error: unknown): SettlementError {
  const message = readErrorString(error, 'message')
  const stack = readErrorString(error, 'stack')
  return Object.freeze({
    ...(message === undefined ? {} : { message }),
    ...(stack === undefined ? {} : { stack }),
  })
}

function readErrorString(error: unknown, field: 'message' | 'stack'): string | undefined {
  if (field === 'message' && typeof error === 'string') return error
  if ((typeof error !== 'object' || error === null) && typeof error !== 'function') return undefined
  try {
    const value: unknown = Reflect.get(error, field)
    return typeof value === 'string' ? value : undefined
  } catch {
    return undefined
  }
}

function deliver({
  observer,
  event,
  onFailure,
}: {
  observer: LifecycleObserver
  event: LifecycleEvent
  onFailure: (error: unknown) => void
}): void {
  try {
    const returned: unknown = observer.onEvent(event)
    if (returned !== undefined) void absorbRejection(returned, onFailure)
  } catch (error) {
    onFailure(error)
  }
}

export function reportPolicyFailure(
  policy: PolicyInfo,
  {
    options,
    error,
    operationId,
  }: { options: ObservationOptions; error: unknown; operationId: symbol },
): void {
  safely(() =>
    options.onDiagnostic?.({
      type: 'policy.failed',
      operationId,
      ...identifyPolicy(policy),
      error,
    }),
  )
}

export function reportCleanupFailure(
  subject: ScopeSubject,
  {
    options,
    error,
    operationId,
  }: { options: ObservationOptions; error: unknown; operationId: symbol },
): void {
  safely(() =>
    options.onDiagnostic?.({
      type: 'cleanup.failed',
      operationId,
      ...identifyCleanup(subject),
      error,
    }),
  )
}

function safely(callback: () => void): void {
  try {
    const returned: unknown = callback()
    if (returned !== undefined) void absorbRejection(returned)
  } catch {
    // An observer cannot affect execution or the other observers.
  }
}

/** Prevents an asynchronous observer's rejection from reaching the host as unhandled. */
async function absorbRejection(
  returned: unknown,
  onFailure: (error: unknown) => void = () => {},
): Promise<void> {
  try {
    await returned
  } catch (error) {
    // Delivery is synchronous, so nothing waits for this result.
    onFailure(error)
  }
}

function isPolicyEventType(type: string): type is PolicyEventType {
  return (
    typeof type === 'string' &&
    type.startsWith('policy.custom.') &&
    type.length > 'policy.custom.'.length
  )
}

function identifyCaller(parentPolicyId: symbol | undefined): Caller {
  return parentPolicyId === undefined ? {} : { parentPolicyId }
}

function correlatePolicy({
  policy,
  parentPolicyId,
  attemptType,
}: PolicyInvocation): PolicyCorrelation {
  return {
    ...identifyPolicy(policy),
    ...identifyCaller(parentPolicyId),
    ...(attemptType === undefined ? {} : { attemptType }),
  }
}

function identifyPolicy(policy: PolicyInfo): PolicyIdentity {
  return {
    policyId: policy.id,
    policyName: policy.name,
    ...(policy.instance === undefined ? {} : { policyInstance: policy.instance }),
  }
}

function identifyAttempt(attempt: AttemptInfo): AttemptIdentity {
  return { attemptId: attempt.id, attemptNumber: attempt.number, attemptType: attempt.type }
}

function identifyScope(subject: ScopeSubject | undefined): ScopeIdentity {
  if (subject === undefined) return { scope: 'operation' }
  return subject.kind === 'attempt'
    ? { scope: 'attempt', ...identifyAttempt(subject.info) }
    : { scope: 'policy', ...identifyPolicy(subject.info) }
}

function identifyCleanup(subject: ScopeSubject): CleanupIdentity {
  return subject.kind === 'attempt' ? identifyAttempt(subject.info) : { policyId: subject.info.id }
}
