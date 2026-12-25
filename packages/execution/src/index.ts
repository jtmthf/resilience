import type { Clock } from '@resilience/time'
import { systemClock } from '@resilience/time/system'
import type { AttemptContext } from './context.js'
import { createLifecyclePublisher, type ObservationOptions } from './observation.js'
import type { Outcome } from './outcome.js'

export type { AttemptContext } from './context.js'
export type {
  AttemptSettledEvent,
  AttemptStartedEvent,
  LifecycleEvent,
  LifecycleObserver,
  ObservationOptions,
  OperationSettledEvent,
  OperationStartedEvent,
} from './observation.js'
export type { Outcome } from './outcome.js'

type Work<T> = (context: AttemptContext) => T

export interface ExecutionOptions extends ObservationOptions {
  /** Supplies start times and event timestamps. Defaults to the system clock. */
  readonly clock?: Clock
}

export async function executeOutcome<T>(
  work: Work<T>,
  options: ExecutionOptions = {},
): Promise<Outcome<Awaited<T>>> {
  const { clock = systemClock } = options
  const operation = Object.freeze({
    id: Symbol('operation'),
    startedAt: clock.monotonicNow(),
  })
  const publisher = createLifecyclePublisher(operation, { ...options, clock })
  publisher?.operationStarted()
  const attempt = Object.freeze({
    id: Symbol('attempt'),
    operationId: operation.id,
    number: 1,
    type: 'initial',
    startedAt: clock.monotonicNow(),
  })
  publisher?.attemptStarted(attempt)
  const outcome = await settle(work, Object.freeze({ operation, attempt }))
  publisher?.attemptSettled(attempt, outcome.kind)
  publisher?.operationSettled(outcome.kind)
  return outcome
}

async function settle<T>(work: Work<T>, context: AttemptContext): Promise<Outcome<Awaited<T>>> {
  try {
    return { kind: 'success', value: await work(context) }
  } catch (error) {
    return { kind: 'failure', error }
  }
}

export async function execute<T>(work: Work<T>, options?: ExecutionOptions): Promise<Awaited<T>> {
  const outcome = await executeOutcome(work, options)
  if (outcome.kind === 'failure') throw outcome.error
  return outcome.value
}

export interface Pipeline {
  readonly execute: typeof execute
  readonly executeOutcome: typeof executeOutcome
}

export function compose(): Pipeline {
  return Object.freeze({ execute, executeOutcome })
}
