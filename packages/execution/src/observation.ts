import type { Clock, Duration, MonotonicInstant, WallClockInstant } from '@resilience/time'
import type { Classification, ClassifierFailedDiagnostic } from './classification.js'
import type { AttemptInfo, AttemptType, OperationInfo, PolicyInfo } from './context.js'
import type { AttemptOutcome, OutcomeKind } from './outcome.js'
import type { RepetitionDenialReason } from './repetition.js'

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

interface Settlement {
  readonly outcome: OutcomeKind
  readonly classification: Classification
}

/** How work ended, without the value it returned or the error it threw. */
interface SettlementSummary extends Settlement {
  readonly duration: Duration
}

export interface OperationStartedEvent extends EventMetadata {
  readonly type: 'operation.started'
  /** Relates the operation's monotonic timestamps to the external timeline. */
  readonly wallTime: WallClockInstant
}

/**
 * Published immediately before the work is invoked. If the attempt is cancelled
 * or expires during delivery, it settles without running the work.
 */
export interface AttemptStartedEvent extends EventMetadata, AttemptIdentity {
  readonly type: 'attempt.started'
}

/** Published exactly once for every attempt that started. */
export interface AttemptSettledEvent extends EventMetadata, AttemptIdentity, SettlementSummary {
  readonly type: 'attempt.settled'
  readonly outcome: AttemptOutcome<unknown>['kind']
  readonly late: boolean
}

/** The kernel refused to invoke the work again. No attempt identity exists. */
export interface RepetitionDeniedEvent extends EventMetadata {
  readonly type: 'repetition.denied'
  readonly reason: RepetitionDenialReason
  /** The type the refused attempt would have had. */
  readonly attemptType: AttemptType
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

export type ExecutionDiagnostic = CleanupDiagnostic | ClassifierFailedDiagnostic
export type ExecutionDiagnosticHandler = (diagnostic: ExecutionDiagnostic) => void

export interface OperationQuiescentEvent extends EventMetadata {
  readonly type: 'operation.quiescent'
}

export interface OperationSettledEvent extends EventMetadata, SettlementSummary {
  readonly policy?: PolicyInfo
  readonly type: 'operation.settled'
}

/** An immutable record of one transition, free of application values and errors. */
export type LifecycleEvent =
  | CleanupFailedEvent
  | OperationStartedEvent
  | AttemptStartedEvent
  | AttemptSettledEvent
  | RepetitionDeniedEvent
  | OperationSettledEvent
  | OperationQuiescentEvent

/**
 * A recipient of lifecycle events with no authority to control execution.
 * Exceptions and rejected promises are contained, and returned promises are
 * never awaited by the operation.
 */
export interface LifecycleObserver {
  onEvent(event: LifecycleEvent): void
}

export interface ObservationOptions {
  /** Receives the original cleanup error, which lifecycle events omit. */
  readonly onDiagnostic?: ((diagnostic: CleanupDiagnostic) => void) | undefined
  /** Receive every event synchronously, in the order given. */
  readonly observers?: readonly LifecycleObserver[] | undefined
  /** Reads the wall clock for every event rather than only when an operation starts. */
  readonly wallTimeOnEveryEvent?: boolean | undefined
}

/** Publishes the transitions of one operation. Call each method after committing its transition. */
export interface LifecyclePublisher {
  cleanupFailed(attempt: AttemptInfo | PolicyInfo): void
  operationStarted(): void
  attemptStarted(attempt: AttemptInfo): void
  attemptSettled(
    attempt: AttemptInfo,
    result: Pick<AttemptSettledEvent, 'outcome' | 'late' | 'classification'>,
  ): void
  repetitionDenied(denial: Pick<RepetitionDeniedEvent, 'reason' | 'attemptType'>): void
  operationQuiescent(): void
  operationSettled(summary: Settlement & Pick<OperationSettledEvent, 'policy'>): void
}

/** Returns undefined without observers so that callers skip all event-only work. */
export function createLifecyclePublisher(
  operation: OperationInfo,
  options: ObservationOptions & { readonly clock: Clock },
): LifecyclePublisher | undefined {
  if (options.observers === undefined || options.observers.length === 0) return undefined
  const { clock, wallTimeOnEveryEvent = false } = options
  const observers = [...options.observers]
  const identity = {
    operationId: operation.id,
    ...(operation.parentId === undefined ? {} : { parentOperationId: operation.parentId }),
    ...(operation.name === undefined ? {} : { operationName: operation.name }),
    ...(operation.dependency === undefined ? {} : { dependency: operation.dependency }),
  }
  let sequence = 0

  function nextMetadata(at: MonotonicInstant): EventMetadata {
    sequence += 1
    return { ...identity, sequence, at }
  }

  function nextMetadataWithOptionalWallTime(at: MonotonicInstant): EventMetadata {
    return { ...nextMetadata(at), ...(wallTimeOnEveryEvent ? { wallTime: clock.wallNow() } : {}) }
  }

  function settlement(
    startedAt: MonotonicInstant,
  ): EventMetadata & { readonly duration: Duration } {
    const at = clock.monotonicNow()
    return { ...nextMetadataWithOptionalWallTime(at), duration: at.since(startedAt) }
  }

  function publish(createEvent: () => LifecycleEvent): void {
    let event: LifecycleEvent
    try {
      event = Object.freeze(createEvent())
    } catch {
      // A failed event-only clock reading loses this event, never the outcome.
      return
    }
    for (const observer of observers) deliver(observer, event)
  }

  return {
    cleanupFailed: (attempt) =>
      publish(() => ({
        type: 'cleanup.failed',
        ...nextMetadataWithOptionalWallTime(clock.monotonicNow()),
        ...identify(attempt),
      })),
    operationStarted: () =>
      publish(() => ({
        type: 'operation.started',
        ...nextMetadata(operation.startedAt),
        wallTime: clock.wallNow(),
      })),
    attemptStarted: (attempt) =>
      publish(() => ({
        type: 'attempt.started',
        ...nextMetadataWithOptionalWallTime(attempt.startedAt),
        ...identify(attempt),
      })),
    attemptSettled: (attempt, { outcome, late, classification }) =>
      publish(() => ({
        type: 'attempt.settled',
        late,
        ...settlement(attempt.startedAt),
        ...identify(attempt),
        outcome,
        classification,
      })),
    repetitionDenied: ({ reason, attemptType }) =>
      publish(() => ({
        type: 'repetition.denied',
        ...nextMetadataWithOptionalWallTime(clock.monotonicNow()),
        reason,
        attemptType,
      })),
    operationQuiescent: () =>
      publish(() => ({
        type: 'operation.quiescent',
        ...nextMetadataWithOptionalWallTime(clock.monotonicNow()),
      })),
    operationSettled: (summary) =>
      publish(() => ({
        type: 'operation.settled',
        ...settlement(operation.startedAt),
        ...summary,
      })),
  }
}

function deliver(observer: LifecycleObserver, event: LifecycleEvent): void {
  safely(() => observer.onEvent(event))
}

export function reportCleanupFailure(
  attempt: AttemptInfo | PolicyInfo,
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
      ...identify(attempt),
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
async function absorbRejection(returned: unknown): Promise<void> {
  try {
    await returned
  } catch {
    // Delivery is synchronous, so nothing waits for this result.
  }
}

function identify(attempt: AttemptInfo): AttemptIdentity
function identify(attempt: AttemptInfo | PolicyInfo): CleanupIdentity
function identify(attempt: AttemptInfo | PolicyInfo): CleanupIdentity {
  if (!('number' in attempt)) return { policyId: attempt.id }
  return { attemptId: attempt.id, attemptNumber: attempt.number, attemptType: attempt.type }
}
