import type { CancellationSource } from '@resiliencejs/cancellation'
import type { Clock, MonotonicInstant } from '@resiliencejs/time'
import type { Attributes } from './attributes.js'
import type { Classification } from './classification.js'
import {
  absorbRejection,
  reportObserverFailure,
  reportPolicyEventFailure,
  type DiagnosticOptions,
} from './diagnostics.js'
import type {
  Caller,
  EventMetadata,
  LifecycleEvent,
  LifecycleObserver,
  ObservedAttributeKey,
  PolicyCorrelation,
  PolicyEventType,
  RepetitionDeniedEvent,
  ScopeIdentity,
  SettlementError,
  SettlementSummary,
} from './events.js'
import {
  identifyAttempt,
  identifyCleanup,
  identifyPolicy,
  type AttemptInfo,
  type AttemptType,
  type OperationInfo,
  type PolicyInfo,
  type ScopeSubject,
} from './identity.js'
import type { AttemptOutcome, Outcome } from './outcome.js'

export interface SettlementProjectionOptions {
  /** Include successful application values, including an explicit undefined value. */
  readonly value?: boolean | undefined
  /** Include best-effort copies of error messages and stacks, never the original error. */
  readonly error?: boolean | undefined
  /** Include exactly these attribute bindings, in this order. */
  readonly attributes?: readonly ObservedAttributeKey[] | undefined
}

export interface ObservationOptions extends DiagnosticOptions {
  /** Receive selected events synchronously, in subscription order. */
  readonly observers?: readonly LifecycleObserver[] | undefined
  /** Reads the wall clock for every interested event rather than only when an operation starts. */
  readonly wallTimeOnEveryEvent?: boolean | undefined
  /** Selects sensitive fields to add to settlement summaries. Everything is omitted by default. */
  readonly settlement?: SettlementProjectionOptions | undefined
}

interface SettlementSource<Result extends Outcome<unknown> = Outcome<unknown>> {
  readonly outcome: Result
  readonly classification: Classification
  readonly attributes: Attributes
}

interface PolicyEventEmission {
  readonly invocation: ObservedInvocation
  /** Whether the invocation has returned, after which it can no longer emit. */
  readonly isClosed: boolean
  readonly type: string
  readonly payload: () => unknown
}

/** What the kernel knows about a policy invocation beyond its public identity. */
export interface ObservedInvocation {
  readonly policy: PolicyInfo
  /** The policy invocation that called this one. */
  readonly parentPolicyId: symbol | undefined
  readonly attemptType: AttemptType | undefined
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

/** Publishes the transitions of one operation. Call each method after committing its transition. */
export interface LifecyclePublisher {
  cleanupFailed(subject: ScopeSubject): void
  operationStarted(): void
  /** Whether an observer is running, so a new event waits until the current stack unwinds. */
  readonly isDelivering: boolean
  policyEntered(invocation: ObservedInvocation): void
  policyExited(invocation: ObservedInvocation, summary: () => SettlementSource): void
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
  const policyStarts = new WeakMap<ObservedInvocation, MonotonicInstant>()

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

  function onObserverFailure(eventType: LifecycleEvent['type'], error: unknown): void {
    reportObserverFailure(eventType, { options, error, operationId: operation.id })
  }

  function interestedObservers(type: LifecycleEvent['type']): LifecycleObserver[] {
    return observers.filter((observer) => {
      try {
        return observer.types === undefined || observer.types.includes(type)
      } catch (error) {
        onObserverFailure(type, error)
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
            onFailure: (error) => onObserverFailure(delivery.event.type, error),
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
        reportPolicyEventFailure(
          { policy: invocation.policy, eventType: type },
          { options, error, operationId: operation.id },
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
}: ObservedInvocation): PolicyCorrelation {
  return {
    ...identifyPolicy(policy),
    ...identifyCaller(parentPolicyId),
    ...(attemptType === undefined ? {} : { attemptType }),
  }
}

function identifyScope(subject: ScopeSubject | undefined): ScopeIdentity {
  if (subject === undefined) return { scope: 'operation' }
  return subject.kind === 'attempt'
    ? { scope: 'attempt', ...identifyAttempt(subject.info) }
    : { scope: 'policy', ...identifyPolicy(subject.info) }
}
