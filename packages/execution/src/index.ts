import {
  createCancellationScope,
  type CancellationScope,
  type CancellationScopeOptions,
} from '@resilience/cancellation'
import { systemTimeSource } from '@resilience/time/system'
import { Attributes, type AttributeKey } from './attributes.js'
import {
  classifyExecutionOutcome,
  classifyOutcome,
  type Classification,
  type ClassifiedOutcome,
  type ExecutionDiagnosticHandler,
  type OutcomeClassifier,
} from './classification.js'
import type { AttemptContext, AttemptInfo, ExecutionContext, ExecutionRuntime } from './context.js'
import { createLifecyclePublisher, type ObservationOptions } from './observation.js'
import type { Outcome } from './outcome.js'

export { Attributes, AttributeKey } from './attributes.js'
export { classifyOutcome } from './classification.js'
export type {
  Classification,
  ClassifiedOutcome,
  ClassifyOutcomeOptions,
  ClassifierFailedDiagnostic,
  CompletionCertainty,
  ExecutionDiagnostic,
  ExecutionDiagnosticHandler,
  FailureCategory,
  HealthImpact,
  OutcomeClassifier,
  PartialClassification,
  Retryability,
} from './classification.js'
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

export interface ExecutionOptions<T = unknown>
  extends ObservationOptions, Pick<CancellationScopeOptions, 'signal' | 'deadline'> {
  /** Attach to a live context, inheriting its cancellation and deadline. */
  readonly parent?: ExecutionContext | undefined
  readonly attributes?: Attributes | undefined
  readonly runtime?: Partial<ExecutionRuntime> | undefined
  readonly name?: string | undefined
  readonly dependency?: string | undefined
  /** Synchronous partial classifications, in descending priority order. */
  readonly classifiers?: readonly OutcomeClassifier<T>[] | undefined
  /** Receives instrumentation failures without changing the execution outcome. */
  readonly onDiagnostic?: ExecutionDiagnosticHandler | undefined
}

const scopes = new WeakMap<ExecutionContext, CancellationScope>()

type Work<T> = (context: AttemptContext) => T

function interruption(scope: CancellationScope): Outcome<never> | undefined {
  const cancellation = scope.cancellation
  if (!cancellation) return undefined
  const { source, reason } = cancellation
  return { kind: source === 'deadline' ? 'timeout' : 'cancelled', error: reason }
}

export async function executeOutcome<T>(
  work: Work<T>,
  options: ExecutionOptions<Awaited<T>> = {},
): Promise<ClassifiedOutcome<Awaited<T>>> {
  const { parent } = options
  const classifiers = options.classifiers ?? []
  const onDiagnostic = options.onDiagnostic
  const parentScope = parent && scopes.get(parent)
  if (parent && !parentScope) throw new TypeError('Expected a parent execution context')
  const services = options.runtime
  const runtime: ExecutionRuntime = Object.freeze({
    time: services?.time ?? parent?.runtime.time ?? systemTimeSource,
    random: services?.random ?? parent?.runtime.random ?? systemRandom,
    generateId: services?.generateId?.bind(services) ?? parent?.runtime.generateId ?? Symbol,
  })
  const operation = Object.freeze({
    id: runtime.generateId(),
    name: options.name,
    dependency: options.dependency,
    startedAt: runtime.time.monotonicNow(),
  })
  const scope = createCancellationScope({
    parent: parentScope,
    signal: options.signal,
    deadline: options.deadline,
    time: runtime.time,
  })
  try {
    const publisher = createLifecyclePublisher(operation, { ...options, clock: runtime.time })
    publisher?.operationStarted()
    function derive(attributes: Attributes, attempt: AttemptInfo): AttemptContext
    function derive(attributes: Attributes, attempt?: AttemptInfo): ExecutionContext
    function derive(attributes: Attributes, attempt?: AttemptInfo): ExecutionContext {
      const branch = Object.freeze({
        signal: scope.signal,
        deadline: scope.deadline,
        operation,
        ...(attempt === undefined ? {} : { attempt }),
        runtime,
        attributes,
        withAttribute<V>(key: AttributeKey<V>, value: V) {
          return derive(attributes.with(key, value), attempt)
        },
      })
      scopes.set(branch, scope)
      return branch
    }
    const operationContext = derive(options.attributes ?? parent?.attributes ?? new Attributes())
    function classifyOperation(outcome: Outcome<Awaited<T>>, invoked: boolean): Classification {
      return classifyOutcome({
        outcome,
        context: operationContext,
        classifiers,
        invoked,
        onDiagnostic,
      })
    }
    const cancelled = interruption(scope)
    if (cancelled) {
      const classification = classifyOperation(cancelled, false)
      publisher?.operationSettled({ outcome: cancelled.kind, classification })
      return { ...cancelled, classification }
    }
    const attempt = Object.freeze({
      id: runtime.generateId(),
      operationId: operation.id,
      number: 1,
      type: 'initial',
      startedAt: runtime.time.monotonicNow(),
    })
    const context = derive(operationContext.attributes, attempt)
    let invoked = false
    // Only the listener contract is needed with ECMAScript-only declarations.
    const signal: {
      addEventListener(type: 'abort', listener: () => void, options: { once: true }): void
    } = context.signal
    const abort = new Promise<Outcome<never>>((resolve) => {
      signal.addEventListener(
        'abort',
        () => {
          const outcome = interruption(scope)
          if (outcome) resolve(outcome)
        },
        { once: true },
      )
    })
    async function invoke(): Promise<Outcome<Awaited<T>>> {
      const before = interruption(scope)
      if (before) return before
      publisher?.attemptStarted(attempt)
      const interrupted = interruption(scope)
      if (!interrupted) invoked = true
      const outcome = interrupted ?? (await captureOutcome(work, context))
      const classification = classifyExecutionOutcome({
        outcome,
        context,
        classifiers,
        invoked,
        subject: 'attempt',
        attempt,
        onDiagnostic,
      })
      publisher?.attemptSettled(attempt, { outcome: outcome.kind, classification })
      // Reading cancellation enforces overdue deadlines even before timer delivery.
      return interruption(scope) ?? outcome
    }
    const result = await Promise.race([abort, invoke()])
    const classification = classifyOperation(result, invoked)
    publisher?.operationSettled({ outcome: result.kind, classification })
    return { ...result, classification }
  } finally {
    scope.dispose()
  }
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
  options: ExecutionOptions<Awaited<T>> = {},
): Promise<Awaited<T>> {
  const outcome = await executeOutcome(work, options)
  if (outcome.kind !== 'success') throw outcome.error
  return outcome.value
}

export interface Pipeline {
  readonly execute: typeof execute
  readonly executeOutcome: typeof executeOutcome
}

export function compose(): Pipeline {
  return Object.freeze({ execute, executeOutcome })
}
