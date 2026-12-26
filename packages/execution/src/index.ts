import { ExecutionScope, whenCancelled } from './scope.js'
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
  type PolicyContext,
  type PolicyInfo,
} from './context.js'
import { ContinuationClosedError, UnsafeRepetitionError } from './errors.js'
import {
  reportCleanupFailure,
  reportPolicyFailure,
  createLifecyclePublisher,
  type ExecutionDiagnosticHandler,
  type LifecycleObserver,
  type ObservationOptions,
  type PolicyInvocation,
} from './observation.js'
import { failure, rejected, success, type AttemptOutcome, type Outcome } from './outcome.js'
import type {
  Continuation,
  ContinuationOverrides,
  Policy,
  RepeatOptions,
  TransformPolicy,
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
  PolicyFailedDiagnostic,
  ObserverFailedDiagnostic,
  OperationQuiescentEvent,
  AttemptSettledEvent,
  AttemptStartedEvent,
  PolicyEnteredEvent,
  PolicyExitedEvent,
  PolicyEvent,
  PolicyEventType,
  PolicyEventFailedDiagnostic,
  PolicyIdentity,
  LifecycleEvent,
  LifecycleObserver,
  ObservedAttribute,
  ObservedAttributeKey,
  ObservationOptions,
  Settlement,
  SettlementError,
  SettlementProjectionOptions,
  SettlementSummary,
  OperationSettledEvent,
  OperationStartedEvent,
  RepetitionDeniedEvent,
  ScopeCancelledEvent,
} from './observation.js'
export { ContinuationClosedError, RejectionError, UnsafeRepetitionError } from './errors.js'
export { failure, rejected, success } from './outcome.js'
export type { AttemptOutcome, Outcome, OutcomeKind } from './outcome.js'
export { definePolicy, defineTransform } from './policy.js'
export type {
  Continuation,
  ContinuationOverrides,
  Policy,
  RepeatOptions,
  TransformPolicy,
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

// The tuple check in compose establishes compatibility at each position.
// The runtime loop needs only the common calling convention.
interface RuntimePolicy extends Pick<Policy, 'name' | 'instance'> {
  readonly transform?: boolean
  wrap(context: PolicyContext, next: Continuation<unknown>): Promise<Outcome<unknown>>
}

interface Execution {
  readonly policies: readonly RuntimePolicy[]
  readonly observers: readonly LifecycleObserver[]
  readonly work: Work<unknown>
  readonly options: ExecutionOptions
}

interface LayerInput {
  /** The policy invocation that made this call, if any. */
  readonly parentPolicyId?: symbol
  readonly owner?: ExecutionScope
  /** Bounds this call. It can end before the owner's scope does. */
  readonly cancellation: CancellationScope
  readonly attributes: Attributes
  readonly attemptType?: AttemptType | undefined
  /** Reports each result delivered under this call, so an interrupted call can disown it. */
  readonly onReceived: (record: Pick<AttemptRecord<unknown>, 'received'>) => void
  /** Whether every enclosing policy invocation is still running. */
  readonly isOpen: () => boolean
}

/** The policies and work downstream of one position in a pipeline. */
interface Layer {
  readonly run: (input: LayerInput) => Promise<Outcome<unknown>>
  /** Whether its values can differ in type from those of the work. */
  readonly isTransformed: boolean
}

function interruption(scope: CancellationScope): AttemptOutcome<never> | undefined {
  const cancellation = scope.cancellation
  if (!cancellation) return undefined
  const { source, reason } = cancellation
  return { kind: source === 'deadline' ? 'timeout' : 'cancelled', error: reason }
}

/** Replaces any other result of an interrupted scope, but keeps an interruption it passes on. */
function preferInterruption(scope: CancellationScope, outcome: Outcome<unknown>): Outcome<unknown> {
  const ended = interruption(scope)
  if (!ended) return outcome
  const isPassedOn =
    outcome.kind !== 'success' &&
    outcome.kind === ended.kind &&
    outcome.error === scope.cancellation?.reason
  return isPassedOn ? outcome : ended
}

/** Resolves once the scope is cancelled, however long its work continues. */
function untilInterrupted(scope: CancellationScope): Promise<AttemptOutcome<never>> {
  return new Promise((resolve) => {
    whenCancelled(scope, () => {
      const outcome = interruption(scope)
      if (outcome) resolve(outcome)
    })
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

function launch({
  policies,
  observers: pipelineObservers,
  work,
  options,
}: Execution): ExecutionHandle<unknown> {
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
    observers: services?.observers ?? parent?.runtime.observers,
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
    observers: [...(runtime.observers ?? []), ...pipelineObservers, ...(options.observers ?? [])],
    onDiagnostic,
    wallTimeOnEveryEvent: options.wallTimeOnEveryEvent,
    settlement: options.settlement,
    clock: runtime.time,
  })

  const rootAttributes = options.attributes ?? parent?.attributes ?? new Attributes()
  let operationContext: ExecutionContext | undefined
  let root: ExecutionScope | undefined
  function openScope(
    { owner: enclosing, cancellation }: Pick<LayerInput, 'owner' | 'cancellation'>,
    source: AttemptInfo | PolicyInfo,
  ): ExecutionScope {
    const owner = new ExecutionScope(cancellation, {
      onFailure(error): void {
        publisher?.cleanupFailed(source)
        reportCleanupFailure(source, { options, error, operationId: operation.id })
      },
      onCancelled(reached): void {
        publisher?.scopeCancelled(reached, source)
      },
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
  const history = new AttemptHistory<unknown>(semantics)
  let started = 0
  let workInvoked = false
  // Only reuse answers issued by this operation. A policy can replay a result
  // from an earlier call, or replace it with a synthetic outcome.
  const classifiedContexts = new WeakMap<
    Outcome<unknown>,
    {
      attributes: Attributes
      invoked: boolean
      answer: Classification
      result: ClassifiedOutcome<unknown>
    }
  >()
  /** An answer about the latest outcome cannot establish that an earlier attempt had no effect. */
  function retainUncertainty(answer: Classification): Classification {
    return answer.completionCertainty === 'not-completed' && history.mayHaveHadEffect
      ? Object.freeze({ ...answer, completionCertainty: 'unknown' })
      : answer
  }
  function classifyOperation(
    outcome: Outcome<unknown>,
    attributes: Attributes,
  ): ClassifiedOutcome<unknown> {
    const cached = classifiedContexts.get(outcome)
    const reusable = cached?.attributes === attributes && cached.invoked === workInvoked
    const answer = reusable
      ? cached.answer
      : classifyExecutionOutcome({
          outcome,
          context:
            attributes === rootAttributes || !root
              ? operationContext
              : createContext({ fields: { operation, runtime }, scope: root }, attributes),
          classifiers,
          invoked: workInvoked,
          subject: 'operation',
          onDiagnostic,
        })
    // Other attempts can start or settle after the classifiers answered.
    const classification = retainUncertainty(answer)
    if (
      reusable &&
      cached.result.classification.completionCertainty === classification.completionCertainty
    )
      return cached.result
    const result = Object.freeze({ ...outcome, classification })
    const entry = { attributes, invoked: workInvoked, answer, result }
    classifiedContexts.set(outcome, entry)
    classifiedContexts.set(result, entry)
    return result
  }
  async function invokeWork(input: LayerInput): Promise<Outcome<unknown>> {
    const { attributes, cancellation, parentPolicyId } = input
    const caller = parentPolicyId === undefined ? {} : { parentPolicyId }
    const typeOf = (number: number): AttemptType =>
      input.attemptType ?? (number === 1 ? 'initial' : 'retry')
    const record = history.reserve(() => !interruption(cancellation))
    if (UnsafeRepetitionError.is(record)) {
      publisher?.repetitionDenied({
        reason: record.reason,
        attemptType: typeOf(started + 1),
        ...caller,
      })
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
      publisher?.attemptStarted(attempt, caller)
      // Observers must receive a queued start before its work can run.
      if (publisher?.isDelivering === true) await Promise.resolve()
      const cancelled = interruption(cancellation)
      if (cancelled) {
        // An announced attempt keeps its number and settles even though its work never ran.
        // No classifier can contradict that, and no reservation remains to block a repetition.
        const classification = Object.freeze({
          ...classifyExecutionOutcome({
            outcome: cancelled,
            context: undefined,
            classifiers: [],
            invoked,
            subject: 'attempt',
            attempt,
            onDiagnostic,
          }),
          healthImpact: 'neutral' as const,
        })
        publisher?.attemptSettled(attempt, {
          outcome: cancelled,
          late: settled,
          classification,
          attributes,
          ...caller,
        })
        return cancelled
      }
      const attemptScope = openScope(input, attempt)
      const context = createContext(
        { fields: { operation, attempt, runtime }, scope: attemptScope },
        attributes,
      )
      invoked = true
      record.invoked = true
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
      publisher?.attemptSettled(attempt, {
        outcome,
        late: settled,
        classification,
        attributes,
        ...caller,
      })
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

  function wrapLayer(downstream: Layer, policy: RuntimePolicy): Layer {
    const run: Layer['run'] = async (input) => {
      const { attributes, isOpen } = input
      const info = Object.freeze({
        id: runtime.generateId(),
        name: policy.name,
        instance: policy.instance,
      })
      const policyScope = openScope(input, info)
      let returned = false
      const isStillOpen = (): boolean => !returned && isOpen()
      const received = new Set<Outcome<unknown>>()
      async function continueDownstream(
        overrides: ContinuationOverrides = {},
      ): Promise<Outcome<unknown>> {
        const enclosing = policyScope.cancellation
        const proceed = ({
          cancellation,
          onReceived,
        }: Pick<LayerInput, 'cancellation' | 'onReceived'>): Promise<Outcome<unknown>> =>
          downstream.run({
            attributes: overrides.attributes ?? attributes,
            attemptType: overrides.attemptType ?? input.attemptType,
            isOpen: isStillOpen,
            owner: policyScope,
            parentPolicyId: info.id,
            cancellation,
            onReceived,
          })
        const { deadline } = overrides
        const narrowed =
          deadline !== undefined && enclosing.deadline.constrain(deadline) !== enclosing.deadline
        // A derived context passed as the overrides carries the signal that already applies.
        const signal = overrides.signal === enclosing.signal ? undefined : overrides.signal
        if (!narrowed && signal === undefined)
          return proceed({ cancellation: enclosing, onReceived: input.onReceived })
        const receipts: Parameters<LayerInput['onReceived']>[0][] = []
        let answer: Outcome<unknown> | undefined
        const outcome = await waitWithin(
          { parent: enclosing, signal, deadline },
          async (cancellation) => {
            answer = await proceed({
              cancellation,
              onReceived(record) {
                receipts.push(record)
                input.onReceived(record)
              },
            })
            return answer
          },
        )
        // The interruption replaced any result that an inner policy already held.
        if (outcome !== answer) for (const record of receipts) record.received = false
        return outcome
      }
      function deliver(
        outcome: Outcome<unknown>,
        branch: Attributes = attributes,
      ): ClassifiedOutcome<unknown> {
        const classified = classifyOperation(outcome, branch)
        received.add(classified)
        return classified
      }
      const canContinue = (): boolean => isStillOpen() && !interruption(policyScope.cancellation)
      async function waitForOutstanding(
        limits: WaitLimits = {},
      ): Promise<ClassifiedOutcome<unknown> | undefined> {
        if (!isStillOpen()) return deliver(rejected(new ContinuationClosedError()))
        const { signal, deadline } = limits
        const outcome = await waitWithin(
          { parent: policyScope.cancellation, signal, deadline },
          () => history.abandonedOutcome(),
        )
        if (outcome === undefined) return undefined
        // The raw value never passed through the transformation this policy sits outside.
        if (downstream.isTransformed && outcome.kind === 'success') return undefined
        for (const record of history.coveredBy(outcome)) {
          record.received = true
          input.onReceived(record)
        }
        return deliver(outcome)
      }
      const next: Continuation<unknown> = Object.freeze(
        Object.assign(
          async (overrides?: ContinuationOverrides) =>
            deliver(
              isStillOpen()
                ? (interruption(policyScope.cancellation) ?? (await continueDownstream(overrides)))
                : rejected(new ContinuationClosedError()),
              overrides?.attributes ?? attributes,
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
      const invocation: PolicyInvocation = {
        policy: info,
        attemptType: input.attemptType,
        ...(input.parentPolicyId === undefined ? {} : { parentPolicyId: input.parentPolicyId }),
      }
      const emitEvent: PolicyContext['emitEvent'] = (type, payload) => {
        publisher?.policyEvent({ invocation, isClosed: returned, type, payload })
      }
      const fields = { operation, policy: info, runtime, storage, emitEvent }
      const context = createContext({ fields, scope: policyScope }, attributes)
      publisher?.policyEntered(invocation)
      if (publisher?.isDelivering === true) await Promise.resolve()
      let outcome: Outcome<unknown> | undefined
      try {
        const cancelled = interruption(policyScope.cancellation)
        if (cancelled !== undefined) {
          outcome = cancelled
          return cancelled
        }
        const returnedOutcome = await policy.wrap(context, next)
        // An outcome retained from another invocation did not come from downstream.
        outcome = received.has(returnedOutcome) ? returnedOutcome : attribute(returnedOutcome, info)
        return preferInterruption(policyScope.cancellation, outcome)
      } catch (error) {
        const ended = interruption(policyScope.cancellation)
        // Passing on the reason for its own interruption is not a defect.
        if (ended && policyScope.cancellation.cancellation?.reason === error) {
          outcome = ended
        } else {
          outcome = { ...failure(error), policy: info }
          reportPolicyFailure(info, { options, error, operationId: operation.id })
        }
        return ended ?? outcome
      } finally {
        returned = true
        policyScope.close(new CancellationError('The policy returned before this work finished'))
        publisher?.policyExited(invocation, () => {
          if (outcome === undefined) throw new TypeError('The policy exited without an outcome')
          // The next outer layer reuses this answer, so observing only adds classifier
          // calls for an outcome that an interruption discards.
          const { classification } = classifyOperation(outcome, attributes)
          return { outcome, classification, attributes }
        })
        layerReturned(policyScope)
      }
    }
    return { run, isTransformed: downstream.isTransformed || policy.transform === true }
  }

  async function runPipeline(): Promise<Outcome<unknown>> {
    const pipeline = policies.reduceRight(wrapLayer, { run: invokeWork, isTransformed: false })
    const outcome = await pipeline.run({
      attributes: rootAttributes,
      isOpen: () => true,
      cancellation: scope,
      onReceived: () => {},
    })
    // A policy's own answer cannot beat an expired deadline either.
    return interruption(scope) ?? outcome
  }

  async function settle(): Promise<ClassifiedOutcome<unknown>> {
    try {
      if (publisher) {
        whenCancelled(scope, ({ source }) => {
          if (!settled) publisher.scopeCancelled(source)
        })
        publisher.operationStarted()
      }
      const outcome =
        interruption(scope) ?? (await Promise.race([untilInterrupted(scope), runPipeline()]))
      settled = true
      // A policy can answer while work it started is still running.
      if (outstanding !== 0) {
        scope.cancel(new CancellationError('The operation settled before this work finished'))
      }
      const result = classifyOperation(outcome, rootAttributes)
      publisher?.operationSettled({
        outcome,
        classification: result.classification,
        attributes: rootAttributes,
      })
      return result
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
): Promise<AttemptOutcome<unknown>> {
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
  /** Pipeline observers, after runtime observers and before execution observers. */
  readonly observers: readonly LifecycleObserver[]
  /** Returns a pipeline with additional observers, leaving this pipeline unchanged. */
  observe(...observers: readonly LifecycleObserver[]): Pipeline
  readonly start: typeof start
  readonly execute: typeof execute
  readonly executeOutcome: typeof executeOutcome
}

type AnyPolicy = Policy | TransformPolicy<never, unknown>
type Composable = AnyPolicy | Pipeline | TransformPipeline<never, unknown, unknown>

type CompatibleWork<T, Input> = Work<T> & ([Awaited<T>] extends [Input] ? unknown : never)

/** Classifiers may see work, intermediate values and the final answer. */
export interface TransformPipeline<Input, Output, Values = Input | Output> {
  readonly policies: readonly AnyPolicy[]
  /** Pipeline observers, after runtime observers and before execution observers. */
  readonly observers: readonly LifecycleObserver[]
  /** Returns a pipeline with additional observers, leaving this pipeline unchanged. */
  readonly observe: (
    ...observers: readonly LifecycleObserver[]
  ) => TransformPipeline<Input, Output, Values>
  readonly start: <T>(
    work: CompatibleWork<T, Input>,
    options?: ExecutionOptions<Values>,
  ) => ExecutionHandle<Output>
  readonly execute: <T>(
    work: CompatibleWork<T, Input>,
    options?: ExecutionOptions<Values>,
  ) => Promise<Awaited<Output>>
  readonly executeOutcome: <T>(
    work: CompatibleWork<T, Input>,
    options?: ExecutionOptions<Values>,
  ) => Promise<ClassifiedOutcome<Output>>
}

// Fold from outside in. Each new output must fit the previous input.
// Keep invalid branches visible when a layer is a union. Using never would
// discard the incompatible alternative and accept the remaining pipeline.
type Connect<Outer, Input, Output, Values> = Outer extends Pipeline
  ? TransformPipeline<Input, Output, Values>
  : Outer extends TransformPipeline<infer Required, infer Result, infer Seen>
    ? [Output] extends [Required]
      ? TransformPipeline<Input, Result, Seen | Values>
      : false
    : false

type Composed<Layers, Outer = Pipeline> = Layers extends readonly [infer Head, ...infer Tail]
  ? Head extends Pipeline
    ? Composed<Tail, Outer>
    : Head extends TransformPolicy<infer Input, infer Output>
      ? Composed<Tail, Connect<Outer, Input, Output, Input | Output>>
      : Head extends TransformPipeline<infer Input, infer Output, infer Values>
        ? Composed<Tail, Connect<Outer, Input, Output, Values>>
        : Composed<Tail, Outer>
  : Layers extends readonly (Policy | Pipeline)[]
    ? Outer
    : false

/**
 * Nests policies around work in the order given, outermost first. A pipeline
 * among the layers contributes its policies and observers in place.
 */
export function compose<const Layers extends readonly Composable[]>(
  ...layers: Layers & (false extends Composed<Layers> ? never : unknown)
): Composed<Layers>
export function compose(...layers: readonly Composable[]): unknown {
  return createPipeline(
    Object.freeze(layers.flatMap((layer) => ('wrap' in layer ? [layer] : layer.policies))),
    Object.freeze(layers.flatMap((layer) => ('wrap' in layer ? [] : layer.observers))),
  )
}

function createPipeline(
  policies: readonly AnyPolicy[],
  observers: readonly LifecycleObserver[],
): unknown {
  return Object.freeze({
    policies,
    observers,
    observe(...additional: readonly LifecycleObserver[]) {
      return createPipeline(policies, Object.freeze([...observers, ...additional]))
    },
    start(work: Work<unknown>, options: ExecutionOptions = {}) {
      return launch({ policies, observers, work, options })
    },
    async executeOutcome(
      work: Work<unknown>,
      options: ExecutionOptions = {},
    ): Promise<ClassifiedOutcome<unknown>> {
      return launch({ policies, observers, work, options }).outcome
    },
    async execute(work: Work<unknown>, options: ExecutionOptions = {}): Promise<unknown> {
      return unwrap(await launch({ policies, observers, work, options }).outcome)
    },
  })
}
