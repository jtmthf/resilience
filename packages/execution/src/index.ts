import { systemTimeSource } from '@resilience/time/system'
import { Attributes, type AttributeKey } from './attributes.js'
import type { AttemptContext, ExecutionRuntime } from './context.js'
import { createLifecyclePublisher, type ObservationOptions } from './observation.js'
import type { Outcome } from './outcome.js'

export { Attributes, AttributeKey } from './attributes.js'
export type {
  AttemptContext,
  AttemptInfo,
  ExecutionContext,
  ExecutionRuntime,
  OperationInfo,
} from './context.js'
export type {
  AttemptSettledEvent,
  AttemptStartedEvent,
  LifecycleEvent,
  LifecycleObserver,
  ObservationOptions,
  OperationSettledEvent,
  OperationStartedEvent,
} from './observation.js'
export type { Outcome, OutcomeKind } from './outcome.js'

const systemRandom = Object.freeze({ next: () => Math.random() })

export interface ExecutionOptions extends ObservationOptions {
  readonly attributes?: Attributes | undefined
  readonly runtime?: Partial<ExecutionRuntime> | undefined
  readonly name?: string | undefined
  readonly dependency?: string | undefined
}

type Work<T> = (context: AttemptContext) => T

export async function executeOutcome<T>(
  work: Work<T>,
  options: ExecutionOptions = {},
): Promise<Outcome<Awaited<T>>> {
  const services = options.runtime
  const runtime: ExecutionRuntime = Object.freeze({
    time: services?.time ?? systemTimeSource,
    random: services?.random ?? systemRandom,
    generateId: services?.generateId?.bind(services) ?? Symbol,
  })
  const operation = Object.freeze({
    id: runtime.generateId(),
    name: options.name,
    dependency: options.dependency,
    startedAt: runtime.time.monotonicNow(),
  })
  const publisher = createLifecyclePublisher(operation, { ...options, clock: runtime.time })
  publisher?.operationStarted()
  const attempt = Object.freeze({
    id: runtime.generateId(),
    operationId: operation.id,
    number: 1,
    type: 'initial',
    startedAt: runtime.time.monotonicNow(),
  })
  publisher?.attemptStarted(attempt)
  function derive(attributes: Attributes): AttemptContext {
    return Object.freeze({
      operation,
      attempt,
      runtime,
      attributes,
      withAttribute<V>(key: AttributeKey<V>, value: V) {
        return derive(attributes.with(key, value))
      },
    })
  }
  const outcome = await captureOutcome(work, derive(options.attributes ?? new Attributes()))
  publisher?.attemptSettled(attempt, outcome.kind)
  publisher?.operationSettled(outcome.kind)
  return outcome
}

async function captureOutcome<T>(
  work: Work<T>,
  context: AttemptContext,
): Promise<Outcome<Awaited<T>>> {
  try {
    return { kind: 'success', value: await work(context) }
  } catch (error) {
    return { kind: 'failure', error }
  }
}

export async function execute<T>(
  work: Work<T>,
  options: ExecutionOptions = {},
): Promise<Awaited<T>> {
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
