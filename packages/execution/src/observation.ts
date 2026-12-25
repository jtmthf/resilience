import type { Clock, Duration, MonotonicInstant, WallClockInstant } from '@resilience/time'
import type { AttemptContext } from './context.js'
import type { Outcome } from './outcome.js'

interface EventMetadata {
  readonly operationId: symbol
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
  readonly attemptType: AttemptContext['attempt']['type']
}

/** How work ended, without the value it returned or the error it threw. */
interface SettlementSummary {
  readonly outcome: Outcome<unknown>['kind']
  readonly duration: Duration
}

export interface OperationStartedEvent extends EventMetadata {
  readonly type: 'operation.started'
  /** Relates the operation's monotonic timestamps to the external timeline. */
  readonly wallTime: WallClockInstant
}

export interface AttemptStartedEvent extends EventMetadata, AttemptIdentity {
  readonly type: 'attempt.started'
}

export interface AttemptSettledEvent extends EventMetadata, AttemptIdentity, SettlementSummary {
  readonly type: 'attempt.settled'
}

export interface OperationSettledEvent extends EventMetadata, SettlementSummary {
  readonly type: 'operation.settled'
}

/** An immutable record of one transition, free of application values and errors. */
export type LifecycleEvent =
  | OperationStartedEvent
  | AttemptStartedEvent
  | AttemptSettledEvent
  | OperationSettledEvent

/**
 * A recipient of lifecycle events with no authority to control execution.
 * Exceptions and rejected promises are contained, and returned promises are
 * never awaited by the operation.
 */
export interface LifecycleObserver {
  onEvent(event: LifecycleEvent): void
}

export interface ObservationOptions {
  /** Receive every event synchronously, in the order given. */
  readonly observers?: readonly LifecycleObserver[]
  /** Reads the wall clock for every event rather than only when an operation starts. */
  readonly wallTimeOnEveryEvent?: boolean
}

/** Publishes the transitions of one operation. Call each method after committing its transition. */
export interface LifecyclePublisher {
  operationStarted(): void
  attemptStarted(attempt: AttemptContext['attempt']): void
  attemptSettled(attempt: AttemptContext['attempt'], outcome: Outcome<unknown>['kind']): void
  operationSettled(outcome: Outcome<unknown>['kind']): void
}

/** Returns undefined without observers so that callers skip all event-only work. */
export function createLifecyclePublisher(
  operation: AttemptContext['operation'],
  options: ObservationOptions & { readonly clock: Clock },
): LifecyclePublisher | undefined {
  if (options.observers === undefined || options.observers.length === 0) return undefined
  const { clock, wallTimeOnEveryEvent = false } = options
  const observers = [...options.observers]
  let sequence = 0

  function correlate(at: MonotonicInstant): EventMetadata {
    sequence += 1
    return { operationId: operation.id, sequence, at }
  }

  function metadata(at: MonotonicInstant): EventMetadata {
    return { ...correlate(at), ...(wallTimeOnEveryEvent ? { wallTime: clock.wallNow() } : {}) }
  }

  function settlement(
    startedAt: MonotonicInstant,
  ): EventMetadata & { readonly duration: Duration } {
    const at = clock.monotonicNow()
    return { ...metadata(at), duration: at.since(startedAt) }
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
    operationStarted: () =>
      publish(() => ({
        type: 'operation.started',
        ...correlate(operation.startedAt),
        wallTime: clock.wallNow(),
      })),
    attemptStarted: (attempt) =>
      publish(() => ({
        type: 'attempt.started',
        ...metadata(attempt.startedAt),
        ...identify(attempt),
      })),
    attemptSettled: (attempt, outcome) =>
      publish(() => ({
        type: 'attempt.settled',
        ...settlement(attempt.startedAt),
        ...identify(attempt),
        outcome,
      })),
    operationSettled: (outcome) =>
      publish(() => ({
        type: 'operation.settled',
        ...settlement(operation.startedAt),
        outcome,
      })),
  }
}

function deliver(observer: LifecycleObserver, event: LifecycleEvent): void {
  try {
    const returned: unknown = observer.onEvent(event)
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

function identify(attempt: AttemptContext['attempt']): AttemptIdentity {
  return { attemptId: attempt.id, attemptNumber: attempt.number, attemptType: attempt.type }
}
