import { ExecutionScope } from './scope.js'
import {
  CancellationError,
  createCancellationScope,
  type CancellationScope,
  type CancellationScopeOptions,
} from '@resilience/cancellation'
import type { Duration } from '@resilience/time'
import { systemTimeSource } from '@resilience/time/system'
import { AttemptHistory, type AttemptRecord } from './attempts.js'
import { Attributes } from './attributes.js'
import {
  classifyExecutionOutcome,
  classifyOutcome,
  type Classification,
  type ClassifiedOutcome,
  type OutcomeClassifier,
} from './classification.js'
import {
  createContext,
  scopeOf,
  type AttemptContext,
  type AttemptInfo,
  type AttemptType,
  type ExecutionContext,
  type ExecutionRuntime,
  type PolicyInfo,
} from './context.js'
import { ContinuationClosedError, UnsafeRepetitionError } from './errors.js'
import {
  reportCleanupFailure,
  createLifecyclePublisher,
  type ExecutionDiagnosticHandler,
  type ObservationOptions,
} from './observation.js'
import { failure, rejected, success, type AttemptOutcome, type Outcome } from './outcome.js'
import type {
  Continuation,
  ContinuationOverrides,
  Policy,
  RepeatOptions,
  WaitLimits,
} from './policy.js'
import { createQuiescence } from './quiescence.js'
import { resolveSemantics, type OperationSemantics } from './repetition.js'
import { OperationStorage } from './storage.js'

export { Attributes, AttributeKey } from './attributes.js'
export { classifyOutcome } from './classification.js'
export type {
  Classification,
  ClassifiedOutcome,
  ClassifyOutcomeOptions,
  ClassifierDiagnosticHandler,
  ClassifierFailedDiagnostic,
  CompletionCertainty,
  FailureCategory,
  HealthImpact,
  OutcomeClassifier,
  PartialClassification,
  Retryability,
} from './classification.js'
export type {
  AttemptContext,
  AttemptInfo,
  AttemptType,
  ExecutionContext,
  ExecutionResources,
  ExecutionRuntime,
  OperationInfo,
  PolicyContext,
  PolicyInfo,
} from './context.js'
export type {
  CleanupDiagnostic,
  CleanupFailedEvent,
  ExecutionDiagnostic,
  ExecutionDiagnosticHandler,
  OperationQuiescentEvent,
  AttemptSettledEvent,
  AttemptStartedEvent,
  LifecycleEvent,
  LifecycleObserver,
  ObservationOptions,
  OperationSettledEvent,
  OperationStartedEvent,
  RepetitionDeniedEvent,
} from './observation.js'
export { ContinuationClosedError, RejectionError, UnsafeRepetitionError } from './errors.js'
export { failure, rejected, success } from './outcome.js'
export type { AttemptOutcome, Outcome, OutcomeKind } from './outcome.js'
export { definePolicy } from './policy.js'
export type {
  Continuation,
  ContinuationOverrides,
  Policy,
  RepeatOptions,
  WaitLimits,
} from './policy.js'
export { checkRepetition } from './repetition.js'
export type {
  AttemptEvidence,
  CheckRepetitionOptions,
  OperationSemantics,
  RepetitionDenialReason,
  RepetitionEligibility,
} from './repetition.js'
export { StorageKey } from './storage.js'
export type { OperationStorage } from './storage.js'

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
  /** Synchronous partial classifications, in descending priority order. */
  readonly classifiers?: readonly OutcomeClassifier<T>[] | undefined
  /** Receives instrumentation failures without changing the execution outcome. */
  readonly onDiagnostic?: ExecutionDiagnosticHandler | undefined
}

type Work<T> = (context: AttemptContext) => T

type WorkResult<T> =
  | { kind: 'success'; value: Awaited<T> }
  | { kind: 'pending'; promise: Promise<Awaited<T>> }

// A plain value must close admission before start() returns. Read a foreign
// thenable's method once and invoke it in a promise job, as await would.
function inspectResult<T>(value: T): WorkResult<T>
function inspectResult(value: unknown): WorkResult<unknown> {
  if (value instanceof Promise) return { kind: 'pending', promise: value }
  const then: unknown =
    value !== null && (typeof value === 'object' || typeof value === 'function')
      ? Reflect.get(value, 'then')
      : undefined
  if (typeof then !== 'function') return { kind: 'success', value }
  const promise = Promise.resolve().then(
    () =>
      new Promise((resolve, reject) => {
        Reflect.apply(then, value, [resolve, reject])
      }),
  )
  return { kind: 'pending', promise }
}

interface Execution<T> {
  readonly policies: readonly Policy[]
  readonly work: Work<T>
  readonly options: ExecutionOptions<Awaited<T>>
}

interface LayerInput {
  readonly owner?: ExecutionScope
  /** Bounds this call. It can end before the owner's scope does. */
  readonly cancellation: CancellationScope
  readonly attributes: Attributes
  readonly attemptType?: AttemptType | undefined
  /** Reports each result delivered under this call, so an expired call can disown it. */
  readonly onReceived: (record: Pick<AttemptRecord<unknown>, 'received'>) => void
  /** Whether every enclosing policy invocation is still running. */
  readonly isOpen: () => boolean
}

/** The policies and work downstream of one position in a pipeline. */
type Layer<T> = (input: LayerInput) => Promise<Outcome<T>>

function interruption(scope: CancellationScope): AttemptOutcome<never> | undefined {
  const cancellation = scope.cancellation
  if (!cancellation) return undefined
  const { source, reason } = cancellation
  return { kind: source === 'deadline' ? 'timeout' : 'cancelled', error: reason }
}

/** Resolves once the scope is cancelled, however long its work continues. */
function untilInterrupted(scope: CancellationScope): Promise<AttemptOutcome<never>> {
  // Only the listener contract is needed with ECMAScript-only declarations.
  const signal: {
    addEventListener(type: 'abort', listener: () => void, options: { once: true }): void
  } = scope.signal
  return new Promise((resolve) => {
    signal.addEventListener(
      'abort',
      () => {
        const outcome = interruption(scope)
        if (outcome) resolve(outcome)
      },
      { once: true },
    )
  })
}

/**
 * Bounds a wait by a new scope, which ends with it. Whatever `run` started can
 * outlive the wait.
 */
async function waitWithin<T>(
  limits: CancellationScopeOptions,
  run: (scope: CancellationScope) => Promise<T>,
): Promise<T | AttemptOutcome<never>> {
  const scope = createCancellationScope(limits)
  try {
    const interrupted = interruption(scope)
    if (interrupted) return interrupted
    const result = await Promise.race([untilInterrupted(scope), run(scope)])
    // An expired deadline wins even if its timer has yet to fire.
    return interruption(scope) ?? result
  } finally {
    scope.dispose()
  }
}

export interface ExecutionHandle<T> {
  readonly operationId: symbol
  cancel(reason?: unknown): void
  readonly outcome: Promise<ClassifiedOutcome<T>>
  /** Number of physical attempts that have yet to finish. */
  readonly outstandingWork: number
  /** Resolves after settlement, outstanding work and scope cleanup. */
  readonly quiescence: Promise<void>
  /** Returns false if the wait expires. Does not cancel work. */
  waitForQuiescence(timeout: Duration): Promise<boolean>
}

function launch<T>({ policies, work, options }: Execution<T>): ExecutionHandle<Awaited<T>> {
  const { parent } = options
  const classifiers = options.classifiers ?? []
  const onDiagnostic = readDiagnosticHandler(options)
  const parentScope = parent && scopeOf(parent)
  if (parent && !parentScope) throw new TypeError('Expected a parent execution context')
  const semantics = resolveSemantics(options.semantics)
  const services = options.runtime
  const runtime: ExecutionRuntime = Object.freeze({
    time: services?.time ?? parent?.runtime.time ?? systemTimeSource,
    random: services?.random ?? parent?.runtime.random ?? systemRandom,
    generateId: services?.generateId?.bind(services) ?? parent?.runtime.generateId ?? Symbol,
  })
  const operation = Object.freeze({
    id: runtime.generateId(),
    ...(parent && { parentId: parent.operation.id }),
    name: options.name,
    dependency: options.dependency,
    semantics,
    startedAt: runtime.time.monotonicNow(),
  })
  const scope = createCancellationScope({
    parent: parentScope?.cancellation,
    signal: options.signal,
    deadline: options.deadline,
    time: runtime.time,
  })
  const publisher = createLifecyclePublisher(operation, {
    observers: options.observers,
    wallTimeOnEveryEvent: options.wallTimeOnEveryEvent,
    clock: runtime.time,
  })

  const rootAttributes = options.attributes ?? parent?.attributes ?? new Attributes()
  let operationContext: ExecutionContext | undefined
  let root: ExecutionScope | undefined
  function openScope(
    { owner: enclosing, cancellation }: Pick<LayerInput, 'owner' | 'cancellation'>,
    source: AttemptInfo | PolicyInfo,
  ): ExecutionScope {
    const owner = new ExecutionScope(cancellation, (error) => {
      publisher?.cleanupFailed(source)
      reportCleanupFailure(source, { options, error, operationId: operation.id })
    })
    operationContext ??= createContext(
      { fields: { operation, runtime }, scope: owner },
      rootAttributes,
    )
    if (enclosing) enclosing.attach(owner)
    else root = owner
    return owner
  }

  let settled = false
  let outstanding = 0
  const { quiescence, waitForQuiescence, finish } = createQuiescence(runtime.time)

  // Inner layers can release as they finish. The outermost layer must also
  // wait for settlement, which may come before or after the pipeline returns.
  let rootReturned = false
  function layerReturned(layer: ExecutionScope): void {
    if (layer !== root) return layer.drain()
    rootReturned = true
    checkQuiescence()
  }

  function checkQuiescence(): void {
    if (!settled || (root && !rootReturned)) return
    scope.dispose()
    if (root) {
      root.drain()
      void root.quiescence.then(complete)
    } else complete()
  }

  function complete(): void {
    finish()
    publisher?.operationQuiescent()
  }

  const storage = new OperationStorage()
  const history = new AttemptHistory<Awaited<T>>(semantics)
  let started = 0
  let workInvoked = false
  function classifyOperation(outcome: Outcome<Awaited<T>>): Classification {
    return classifyExecutionOutcome({
      outcome,
      context: operationContext,
      classifiers,
      invoked: workInvoked,
      subject: 'operation',
      onDiagnostic,
    })
  }
  async function invokeWork(input: LayerInput): Promise<Outcome<Awaited<T>>> {
    const { attributes, cancellation } = input
    const typeOf = (number: number): AttemptType =>
      input.attemptType ?? (number === 1 ? 'initial' : 'retry')
    const record = history.reserve()
    if (UnsafeRepetitionError.is(record)) {
      publisher?.repetitionDenied({ reason: record.reason, attemptType: typeOf(started + 1) })
      return rejected(record)
    }
    let invoked = false
    try {
      const id = runtime.generateId()
      const startedAt = runtime.time.monotonicNow()
      const before = interruption(cancellation)
      if (before) return before
      const number = ++started
      const attempt = Object.freeze({
        id,
        operationId: operation.id,
        number,
        type: typeOf(number),
        startedAt,
      })
      publisher?.attemptStarted(attempt)
      const cancelled = interruption(cancellation)
      if (cancelled) {
        // Only invoked work takes a number, unless an observer already started the next attempt.
        if (started === number) started--
        return cancelled
      }
      const attemptScope = openScope(input, attempt)
      const context = createContext(
        { fields: { operation, attempt, runtime }, scope: attemptScope },
        attributes,
      )
      invoked = true
      workInvoked = true
      outstanding++
      const outcome = await captureOutcome(work, { context, scope: attemptScope })
      outstanding--
      const classification = classifyExecutionOutcome({
        outcome,
        context,
        classifiers,
        invoked,
        subject: 'attempt',
        attempt,
        onDiagnostic,
      })
      history.settle(record, { outcome, classification })
      publisher?.attemptSettled(attempt, { outcome: outcome.kind, late: settled, classification })
      layerReturned(attemptScope)
      // Reading cancellation enforces overdue deadlines even before timer delivery.
      const ended = interruption(cancellation)
      if (ended) return ended
      record.received = true
      input.onReceived(record)
      return outcome
    } finally {
      if (!invoked) history.release(record)
    }
  }

  function wrapLayer(downstream: Layer<Awaited<T>>, policy: Policy): Layer<Awaited<T>> {
    return async (input) => {
      const { attributes, isOpen } = input
      const info = Object.freeze({
        id: runtime.generateId(),
        name: policy.name,
        instance: policy.instance,
      })
      const policyScope = openScope(input, info)
      let returned = false
      const isStillOpen = (): boolean => !returned && isOpen()
      const received = new Set<Outcome<Awaited<T>>>()
      async function continueDownstream(
        overrides: ContinuationOverrides = {},
      ): Promise<Outcome<Awaited<T>>> {
        const enclosing = policyScope.cancellation
        const run = ({
          cancellation,
          onReceived,
        }: Pick<LayerInput, 'cancellation' | 'onReceived'>): Promise<Outcome<Awaited<T>>> =>
          downstream({
            attributes: overrides.attributes ?? attributes,
            attemptType: overrides.attemptType ?? input.attemptType,
            isOpen: isStillOpen,
            owner: policyScope,
            cancellation,
            onReceived,
          })
        const { deadline } = overrides
        const narrowed =
          deadline !== undefined && enclosing.deadline.constrain(deadline) !== enclosing.deadline
        if (!narrowed) return run({ cancellation: enclosing, onReceived: input.onReceived })
        const receipts: Parameters<LayerInput['onReceived']>[0][] = []
        let answer: Outcome<Awaited<T>> | undefined
        const outcome = await waitWithin({ parent: enclosing, deadline }, async (cancellation) => {
          answer = await run({
            cancellation,
            onReceived(record) {
              receipts.push(record)
              input.onReceived(record)
            },
          })
          return answer
        })
        // The timeout replaced any result that an inner policy already held.
        if (outcome !== answer) for (const record of receipts) record.received = false
        return outcome
      }
      function deliver(outcome: Outcome<Awaited<T>>): ClassifiedOutcome<Awaited<T>> {
        const classification = classifyOutcome({
          outcome,
          context,
          classifiers,
          invoked: workInvoked,
          onDiagnostic,
        })
        const classified = { ...outcome, classification }
        received.add(classified)
        return classified
      }
      const canContinue = (): boolean => isStillOpen() && !interruption(policyScope.cancellation)
      async function waitForOutstanding(
        limits: WaitLimits = {},
      ): Promise<ClassifiedOutcome<Awaited<T>> | undefined> {
        if (!isStillOpen()) return deliver(rejected(new ContinuationClosedError()))
        const { signal, deadline } = limits
        const outcome = await waitWithin(
          { parent: policyScope.cancellation, signal, deadline },
          () => history.unreceivedOutcome(),
        )
        if (outcome === undefined) return undefined
        for (const record of history.coveredBy(outcome)) {
          record.received = true
          input.onReceived(record)
        }
        return deliver(outcome)
      }
      const next: Continuation<Awaited<T>> = Object.freeze(
        Object.assign(
          async (overrides?: ContinuationOverrides) =>
            deliver(
              isStillOpen()
                ? (interruption(policyScope.cancellation) ?? (await continueDownstream(overrides)))
                : rejected(new ContinuationClosedError()),
            ),
          {
            checkRepetition: () => history.check(),
            shouldRepeat: (
              { classification: { retryability } }: ClassifiedOutcome<unknown>,
              { retryUnknown = false }: RepeatOptions = {},
            ) =>
              (retryability === 'retryable' || (retryUnknown && retryability === 'unknown')) &&
              canContinue() &&
              history.check().eligible,
            waitForOutstanding,
          },
        ),
      )
      const fields = { operation, policy: info, runtime, storage }
      const context = createContext({ fields, scope: policyScope }, attributes)
      try {
        const outcome = await policy.wrap(context, next)
        // An outcome retained from another invocation did not come from downstream.
        return received.has(outcome) ? outcome : attribute(outcome, info)
      } catch (error) {
        return { ...failure(error), policy: info }
      } finally {
        returned = true
        policyScope.close(new CancellationError('The policy returned before this work finished'))
        layerReturned(policyScope)
      }
    }
  }

  async function runPipeline(): Promise<Outcome<Awaited<T>>> {
    const pipeline = policies.reduceRight(wrapLayer, invokeWork)
    const outcome = await pipeline({
      attributes: rootAttributes,
      isOpen: () => true,
      cancellation: scope,
      onReceived: () => {},
    })
    // A policy's own answer cannot beat an expired deadline either.
    return interruption(scope) ?? outcome
  }

  async function settle(): Promise<ClassifiedOutcome<Awaited<T>>> {
    try {
      publisher?.operationStarted()
      const outcome =
        interruption(scope) ?? (await Promise.race([untilInterrupted(scope), runPipeline()]))
      settled = true
      // A policy can answer while work it started is still running.
      if (outstanding !== 0) {
        scope.cancel(new CancellationError('The operation settled before this work finished'))
      }
      const classification = classifyOperation(outcome)
      publisher?.operationSettled({ outcome: outcome.kind, classification })
      return { ...outcome, classification }
    } finally {
      if (!settled) scope.dispose()
      checkQuiescence()
    }
  }

  const handle = Object.freeze({
    operationId: operation.id,
    cancel(reason?: unknown) {
      if (!settled) scope.cancel(reason)
    },
    outcome: settle(),
    get outstandingWork() {
      return outstanding + (root?.outstandingWork ?? 0)
    },
    quiescence,
    waitForQuiescence,
  })
  parentScope?.attach(handle)
  return handle
}

async function captureOutcome<T>(
  work: Work<T>,
  { context, scope }: { context: AttemptContext; scope: ExecutionScope },
): Promise<AttemptOutcome<Awaited<T>>> {
  try {
    const result = inspectResult(work(context))
    return result.kind === 'success' ? result : success(await result.promise)
  } catch (error) {
    return failure(error)
  } finally {
    scope.close()
  }
}

/** Records the policy that supplied an outcome. Throws if an untyped policy supplied none. */
function attribute<T>(outcome: Outcome<T>, policy: PolicyInfo): Outcome<T> {
  return outcome.kind === 'success' ? { ...success(outcome.value), policy } : { ...outcome, policy }
}

function unwrap<T>(outcome: Outcome<T>): T {
  if (outcome.kind !== 'success') throw outcome.error
  return outcome.value
}

export function start<T>(
  work: Work<T>,
  options: ExecutionOptions<Awaited<T>> = {},
): ExecutionHandle<Awaited<T>> {
  return compose().start(work, options)
}

export function executeOutcome<T>(
  work: Work<T>,
  options: ExecutionOptions<Awaited<T>> = {},
): Promise<ClassifiedOutcome<Awaited<T>>> {
  return compose().executeOutcome(work, options)
}

export function execute<T>(
  work: Work<T>,
  options: ExecutionOptions<Awaited<T>> = {},
): Promise<Awaited<T>> {
  return compose().execute(work, options)
}

export interface Pipeline {
  /** Every policy, including those from nested pipelines, outermost first. */
  readonly policies: readonly Policy[]
  readonly start: typeof start
  readonly execute: typeof execute
  readonly executeOutcome: typeof executeOutcome
}

/**
 * Nests policies around work in the order given, outermost first. A pipeline
 * among the layers contributes its policies in place.
 */
export function compose(...layers: readonly (Policy | Pipeline)[]): Pipeline {
  const policies = Object.freeze(
    layers.flatMap((layer) => ('wrap' in layer ? [layer] : layer.policies)),
  )
  return Object.freeze({
    policies,
    start<T>(work: Work<T>, options: ExecutionOptions<Awaited<T>> = {}) {
      return launch({ policies, work, options })
    },
    async executeOutcome<T>(
      work: Work<T>,
      options: ExecutionOptions<Awaited<T>> = {},
    ): Promise<ClassifiedOutcome<Awaited<T>>> {
      return launch({ policies, work, options }).outcome
    },
    async execute<T>(
      work: Work<T>,
      options: ExecutionOptions<Awaited<T>> = {},
    ): Promise<Awaited<T>> {
      return unwrap(await launch({ policies, work, options }).outcome)
    },
  })
}
