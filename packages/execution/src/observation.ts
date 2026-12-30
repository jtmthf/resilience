import type { CancellationSource } from '@resiliencejs/cancellation'
import type { Clock, MonotonicInstant } from '@resiliencejs/time'
import type { Attributes } from './attributes.js'
import type { Classification } from './classification.js'
import { reportPolicyEventFailure, type DiagnosticOptions } from './diagnostics.js'
import { EventDelivery } from './event-delivery.js'
import type {
  AttemptSettledEvent,
  AttemptStartedEvent,
  Caller,
  EventMetadata,
  LifecycleObserver,
  ObservedAttributeKey,
  OperationSettledEvent,
  PolicyCorrelation,
  PolicyEventType,
  PolicyExitedEvent,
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

type AttemptSettlement = SettlementSource<AttemptOutcome<unknown>> &
  Caller & { readonly late: boolean }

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
  /** When an observer learned that the policy was entered, until it learns of the exit. */
  enteredAsObserved: MonotonicInstant | undefined
}

/** An event whose optional fields are still being added, so that absent ones stay absent. */
type Draft<Event> = { -readonly [Key in keyof Event]: Event[Key] }

/** Creates the publisher of one operation, or undefined without observers or diagnostics. */
export function createLifecyclePublisher(
  operation: OperationInfo,
  options: PublisherOptions,
): LifecyclePublisher | undefined {
  const observers = [...(options.observers ?? [])]
  if (observers.length === 0 && options.onDiagnostic === undefined) return undefined
  return new LifecyclePublisher(operation, { options, observers })
}

interface PublisherOptions extends ObservationOptions {
  readonly clock: Clock
}

/**
 * Publishes the transitions of one operation. Call each method after committing its transition.
 * A class for the sake of its getter (ADR 0034).
 */
export class LifecyclePublisher {
  readonly #operation: OperationInfo
  readonly #options: PublisherOptions
  readonly #delivery: EventDelivery
  #sequence = 0

  constructor(
    operation: OperationInfo,
    {
      options,
      observers,
    }: { readonly options: PublisherOptions; readonly observers: readonly LifecycleObserver[] },
  ) {
    this.#operation = operation
    this.#options = options
    this.#delivery = new EventDelivery({ operationId: operation.id, options, observers })
  }

  /** Whether an observer is running, so a new event waits until the current stack unwinds. */
  get isDelivering(): boolean {
    return this.#delivery.isRunning
  }

  cleanupFailed(subject: ScopeSubject): void {
    this.#delivery.publish('cleanup.failed', () =>
      this.#describe({
        type: 'cleanup.failed',
        ...this.#identify(this.#now()),
        ...identifyCleanup(subject),
      }),
    )
  }

  operationStarted(): void {
    this.#delivery.publish('operation.started', () =>
      this.#name({
        type: 'operation.started',
        operationId: this.#operation.id,
        sequence: ++this.#sequence,
        at: this.#operation.startedAt,
        wallTime: this.#options.clock.wallNow(),
      }),
    )
  }

  policyEntered(invocation: ObservedInvocation): void {
    const exits = this.#delivery.interestedIn('policy.exited')
    const entries = this.#delivery.interestedIn('policy.entered')
    if (exits.length === 0 && entries.length === 0) return
    let at: MonotonicInstant
    try {
      at = this.#now()
    } catch {
      return
    }
    if (exits.length !== 0) invocation.enteredAsObserved = at
    this.#delivery.publish('policy.entered', () => {
      const { id, name } = invocation.policy
      return this.#correlate(
        {
          type: 'policy.entered',
          operationId: this.#operation.id,
          sequence: ++this.#sequence,
          at,
          policyId: id,
          policyName: name,
        },
        invocation,
      )
    })
  }

  policyExited(invocation: ObservedInvocation, summary: () => SettlementSource): void {
    const startedAt = invocation.enteredAsObserved
    if (startedAt === undefined) return
    invocation.enteredAsObserved = undefined
    this.#delivery.publish('policy.exited', () => {
      const source = summary()
      const { id, name } = invocation.policy
      const at = this.#now()
      const event: Draft<PolicyExitedEvent> = {
        type: 'policy.exited',
        operationId: this.#operation.id,
        sequence: ++this.#sequence,
        at,
        duration: at.since(startedAt),
        outcome: source.outcome.kind,
        classification: source.classification,
        policyId: id,
        policyName: name,
      }
      return this.#correlate(this.#disclose(event, source), invocation)
    })
  }

  policyEvent({ invocation, isClosed, type, payload }: PolicyEventEmission): void {
    const onFailure = (error: unknown): void => {
      reportPolicyEventFailure(
        { policy: invocation.policy, eventType: type },
        { options: this.#options, error, operationId: this.#operation.id },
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
    this.#delivery.publish(type, () => {
      let disclosed: unknown
      try {
        disclosed = payload()
      } catch (error) {
        onFailure(error)
        return undefined
      }
      const { id, name } = invocation.policy
      return this.#correlate(
        {
          type,
          ...this.#identify(this.#now()),
          policyId: id,
          policyName: name,
          payload: disclosed,
        },
        invocation,
      )
    })
  }

  attemptStarted(attempt: AttemptInfo, { parentPolicyId }: Caller): void {
    this.#delivery.publish('attempt.started', () => {
      const event: Draft<AttemptStartedEvent> = {
        type: 'attempt.started',
        operationId: this.#operation.id,
        sequence: ++this.#sequence,
        at: attempt.startedAt,
        attemptId: attempt.id,
        attemptNumber: attempt.number,
        attemptType: attempt.type,
      }
      if (parentPolicyId !== undefined) event.parentPolicyId = parentPolicyId
      return this.#describe(event)
    })
  }

  attemptSettled(attempt: AttemptInfo, source: AttemptSettlement): void {
    this.#delivery.publish('attempt.settled', () => {
      const at = this.#now()
      const event: Draft<AttemptSettledEvent> = {
        type: 'attempt.settled',
        operationId: this.#operation.id,
        sequence: ++this.#sequence,
        at,
        late: source.late,
        duration: at.since(attempt.startedAt),
        outcome: source.outcome.kind,
        classification: source.classification,
        attemptId: attempt.id,
        attemptNumber: attempt.number,
        attemptType: attempt.type,
      }
      if (source.parentPolicyId !== undefined) event.parentPolicyId = source.parentPolicyId
      return this.#disclose(this.#describe(event), source)
    })
  }

  repetitionDenied({
    reason,
    attemptType,
    parentPolicyId,
  }: Pick<RepetitionDeniedEvent, 'reason' | 'attemptType' | 'parentPolicyId'>): void {
    this.#delivery.publish('repetition.denied', () =>
      this.#describe({
        type: 'repetition.denied',
        ...this.#identify(this.#now()),
        reason,
        attemptType,
        ...(parentPolicyId === undefined ? {} : { parentPolicyId }),
      }),
    )
  }

  /** Omit the subject for the scope of the operation itself. */
  scopeCancelled(source: CancellationSource, subject?: ScopeSubject): void {
    this.#delivery.publish('scope.cancelled', () =>
      this.#describe({
        type: 'scope.cancelled',
        ...this.#identify(this.#now()),
        source,
        ...identifyScope(subject),
      }),
    )
  }

  operationQuiescent(): void {
    this.#delivery.publish('operation.quiescent', () =>
      this.#describe({
        type: 'operation.quiescent',
        operationId: this.#operation.id,
        at: this.#now(),
        sequence: ++this.#sequence,
      }),
    )
  }

  operationSettled(source: SettlementSource): void {
    this.#delivery.publish('operation.settled', () => {
      const at = this.#now()
      const event: Draft<OperationSettledEvent> = {
        type: 'operation.settled',
        operationId: this.#operation.id,
        sequence: ++this.#sequence,
        at,
        duration: at.since(this.#operation.startedAt),
        outcome: source.outcome.kind,
        classification: source.classification,
      }
      if (source.outcome.policy) event.policy = source.outcome.policy
      return this.#disclose(this.#describe(event), source)
    })
  }

  #now(): MonotonicInstant {
    return this.#options.clock.monotonicNow()
  }

  // Events that an operation publishes without anything going wrong write these out, because a
  // spread costs as much as the rest of the event.
  #identify(at: MonotonicInstant): Pick<EventMetadata, 'operationId' | 'sequence' | 'at'> {
    return { operationId: this.#operation.id, sequence: ++this.#sequence, at }
  }

  /** Adds what the caller declared about the operation. */
  #name<Event extends EventMetadata>(event: Event): Event {
    const { parentId, name, dependency } = this.#operation
    const named: Draft<EventMetadata> = event
    if (parentId !== undefined) named.parentOperationId = parentId
    if (name !== undefined) named.operationName = name
    if (dependency !== undefined) named.dependency = dependency
    return event
  }

  #describe<Event extends EventMetadata>(event: Event): Event {
    const { clock, wallTimeOnEveryEvent = false } = this.#options
    const described: Draft<EventMetadata> = this.#name(event)
    if (wallTimeOnEveryEvent) described.wallTime = clock.wallNow()
    return event
  }

  #correlate<Event extends EventMetadata & PolicyCorrelation>(
    event: Event,
    { policy: { instance }, parentPolicyId, attemptType }: ObservedInvocation,
  ): Event {
    const correlated: Draft<PolicyCorrelation> = event
    if (instance !== undefined) correlated.policyInstance = instance
    if (parentPolicyId !== undefined) correlated.parentPolicyId = parentPolicyId
    if (attemptType !== undefined) correlated.attemptType = attemptType
    return this.#describe(event)
  }

  /** Adds the application data that the caller selected. */
  #disclose<Event extends SettlementSummary>(event: Event, source: SettlementSource): Event {
    const projection = this.#options.settlement
    if (projection === undefined) return event
    return Object.assign(event, projectSettlement({ ...source, projection }))
  }
}

function projectSettlement({
  outcome,
  attributes,
  projection,
}: {
  outcome: Outcome<unknown>
  attributes: Attributes
  projection: SettlementProjectionOptions
}): Partial<SettlementSummary> {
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

function isPolicyEventType(type: string): type is PolicyEventType {
  return (
    typeof type === 'string' &&
    type.startsWith('policy.custom.') &&
    type.length > 'policy.custom.'.length
  )
}

function identifyScope(subject: ScopeSubject | undefined): ScopeIdentity {
  if (subject === undefined) return { scope: 'operation' }
  return subject.kind === 'attempt'
    ? { scope: 'attempt', ...identifyAttempt(subject.info) }
    : { scope: 'policy', ...identifyPolicy(subject.info) }
}
