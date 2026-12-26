import {
  CancellationError,
  createCancellationScope,
  type CancellationScopeOptions,
} from '@resilience/cancellation'
import { systemTimeSource } from '@resilience/time/system'
import { createAttemptLayer } from './attempt-invocation.js'
import { AttemptDelivery, AttemptHistory } from './attempts.js'
import { Attributes } from './attributes.js'
import type { ClassifiedOutcome } from './classification.js'
import { OperationClassification, type OutcomeClassifier } from './classifier.js'
import { scopeOf, type ExecutionContext, type ExecutionRuntime } from './context.js'
import {
  reportCleanupFailure,
  reportPolicyFailure,
  type ExecutionDiagnosticHandler,
} from './diagnostics.js'
import type { LifecycleObserver } from './events.js'
import type { ExecutionHandle } from './handle.js'
import type { PolicyInfo } from './identity.js'
import { interruption, untilInterrupted } from './interruption.js'
import type { OperationServices } from './layer.js'
import { createLifecyclePublisher, type ObservationOptions } from './observation.js'
import { OperationScopes } from './operation-scopes.js'
import type { Outcome } from './outcome.js'
import { createPolicyLayer, type RuntimePolicy } from './policy-invocation.js'
import { resolveOperation, type Operation } from './operation.js'
import { whenCancelled } from './scope.js'
import type { OperationSemantics } from './semantics.js'
import { OperationStorage } from './storage.js'
import type { Work } from './work.js'

const systemRandom = Object.freeze({ next: () => Math.random() })

function readDiagnosticHandler(options: {
  readonly onDiagnostic?: ExecutionDiagnosticHandler | undefined
}): ExecutionDiagnosticHandler | undefined {
  try {
    return options.onDiagnostic
  } catch {
    return undefined
  }
}

export interface ExecutionOptions<T = unknown>
  extends ObservationOptions, Pick<CancellationScopeOptions, 'signal' | 'deadline'> {
  /** Attach to a live context, inheriting its cancellation and deadline. */
  readonly parent?: ExecutionContext | undefined
  readonly attributes?: Attributes | undefined
  readonly runtime?: Partial<ExecutionRuntime> | undefined
  readonly name?: string | undefined
  readonly dependency?: string | undefined
  /**
   * The guarantee about repeating this operation, which defaults to
   * non-idempotent. Children never inherit it or its key.
   */
  readonly semantics?: OperationSemantics | undefined
  /**
   * Synchronous partial classifications, in descending priority order. They are
   * not consulted about an interruption that kept the work from running.
   */
  readonly classifiers?: readonly OutcomeClassifier<T>[] | undefined
  /** Receives instrumentation failures without changing the execution outcome. */
  readonly onDiagnostic?: ExecutionDiagnosticHandler | undefined
}

interface Execution {
  readonly policies: readonly RuntimePolicy[]
  readonly observers: readonly LifecycleObserver[]
  readonly work: Work<unknown> | Operation<unknown>
  readonly options: ExecutionOptions
}

function resolveRuntime(
  services: Partial<ExecutionRuntime> | undefined,
  inherited: ExecutionRuntime | undefined,
): ExecutionRuntime {
  const parent: Partial<ExecutionRuntime> = inherited ?? {}
  return Object.freeze({
    time: services?.time ?? parent.time ?? systemTimeSource,
    random: services?.random ?? parent.random ?? systemRandom,
    generateId: services?.generateId?.bind(services) ?? parent.generateId ?? Symbol,
    observers: services?.observers ?? parent.observers,
  })
}

/** Starts one logical operation, running its work inside the policies, outermost first. */
export function launch({
  policies,
  observers: pipelineObservers,
  work: input,
  options,
}: Execution): ExecutionHandle<unknown> {
  const { parent } = options
  const classifiers = options.classifiers ?? []
  const onDiagnostic = readDiagnosticHandler(options)
  const parentScope = parent && scopeOf(parent)
  if (parent && !parentScope) throw new TypeError('Expected a parent execution context')
  const { semantics, work } = resolveOperation(input, options.semantics)
  const runtime = resolveRuntime(options.runtime, parent?.runtime)
  const operation = Object.freeze({
    id: runtime.generateId(),
    ...(parent && { parentId: parent.operation.id }),
    name: options.name,
    dependency: options.dependency,
    semantics,
    startedAt: runtime.time.monotonicNow(),
  })
  const cancellation = createCancellationScope({
    parent: parentScope?.cancellation,
    signal: options.signal,
    deadline: options.deadline,
    time: runtime.time,
  })
  const publisher = createLifecyclePublisher(operation, {
    observers: [...(runtime.observers ?? []), ...pipelineObservers, ...(options.observers ?? [])],
    onDiagnostic,
    wallTimeOnEveryEvent: options.wallTimeOnEveryEvent,
    settlement: options.settlement,
    clock: runtime.time,
  })
  const attributes = options.attributes ?? parent?.attributes ?? new Attributes()
  const scopes = new OperationScopes({
    operation,
    runtime,
    attributes,
    cancellation,
    publisher,
    onCleanupFailure(subject, error): void {
      reportCleanupFailure(subject, { options, error, operationId: operation.id })
    },
  })
  const history = new AttemptHistory<unknown>(semantics)
  const classifications = new OperationClassification({ classifiers, history, onDiagnostic })
  const services: OperationServices = {
    operation,
    runtime,
    publisher,
    scopes,
    history,
    classifications,
  }
  const policyServices = {
    ...services,
    storage: new OperationStorage(),
    onPolicyFailure(policy: PolicyInfo, error: unknown): void {
      reportPolicyFailure(policy, { options, error, operationId: operation.id })
    },
  }

  function runPipeline(): Promise<Outcome<unknown>> {
    const pipeline = policies.reduceRight(
      (downstream, policy) => createPolicyLayer({ policy, downstream }, policyServices),
      createAttemptLayer(work, services),
    )
    return pipeline.run({
      attributes,
      isOpen: () => true,
      cancellation,
      delivery: new AttemptDelivery(),
    })
  }

  async function settle(): Promise<ClassifiedOutcome<unknown>> {
    try {
      if (publisher) {
        whenCancelled(cancellation, ({ source }) => {
          if (!scopes.isSettled) publisher.scopeCancelled(source)
        })
        publisher.operationStarted()
      }
      const answer =
        interruption(cancellation) ??
        (await Promise.race([untilInterrupted(cancellation), runPipeline()]))
      // The scope can be interrupted after the pipeline answers but before this resumes.
      const outcome = interruption(cancellation) ?? answer
      scopes.markSettled()
      // A policy can answer while work it started is still running.
      if (history.outstandingWork !== 0) {
        cancellation.cancel(
          new CancellationError('The operation settled before this work finished'),
        )
      }
      const { contextWith } = scopes
      const result = classifications.ofOperation(outcome, { attributes, contextWith })
      publisher?.operationSettled({ outcome, classification: result.classification, attributes })
      return result
    } finally {
      scopes.settlementEnded()
    }
  }

  const handle = Object.freeze({
    operationId: operation.id,
    cancel(reason?: unknown) {
      if (!scopes.isSettled) cancellation.cancel(reason)
    },
    outcome: settle(),
    get outstandingWork() {
      return history.outstandingWork + scopes.outstandingWork
    },
    ...scopes.completion,
  })
  parentScope?.attach(handle)
  return handle
}
