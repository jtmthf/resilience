import {
  cancelLazily,
  CancellationError,
  createCancellationScope,
  whenCancelled,
  type CancellationScope,
  type CancellationScopeOptions,
} from '@resilience/cancellation'
import { systemTimeSource } from '@resilience/time/system'
import { AttemptHistory } from './attempts.js'
import { Attributes } from './attributes.js'
import type { ClassifiedOutcome } from './classification.js'
import { OperationClassification, type OutcomeClassifier } from './classifier.js'
import type { ExecutionContext, ExecutionRuntime } from './context.js'
import { OperationContextView, scopeOf } from './context-view.js'
import {
  reportCleanupFailure,
  reportPolicyFailure,
  type ExecutionDiagnosticHandler,
} from './diagnostics.js'
import type { LifecycleObserver } from './events.js'
import { Extent } from './extent.js'
import type { ExecutionHandle } from './handle.js'
import { createId, type OperationInfo, type PolicyInfo, type ScopeSubject } from './identity.js'
import type { JoinedAttempt, LayerCall, OperationScope, OperationServices } from './layer.js'
import {
  createLifecyclePublisher,
  type LifecyclePublisher,
  type ObservationOptions,
} from './observation.js'
import type { Outcome } from './outcome.js'
import type { Repetition } from './policy.js'
import type { Plan } from './plan.js'
import { createQuiescence } from './quiescence.js'
import { resolveOperation, type Operation } from './operation.js'
import { instantOf, readClock, type Reading } from './reading.js'
import type { OperationSemantics } from './semantics.js'
import { promised, type Settling } from './settling.js'
import { OperationStorage } from './storage.js'
import type { Work } from './work.js'

export const EMPTY_ATTRIBUTES: Attributes = new Attributes()
export const NO_OPTIONS: ExecutionOptions = Object.freeze({})
const NO_CLASSIFIERS: readonly OutcomeClassifier[] = []

const systemRandom = Object.freeze({ next: () => Math.random() })

export function readDiagnosticHandler(options: {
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

export interface Execution {
  readonly plan: Plan
  readonly work: Work<unknown> | Operation<unknown>
  readonly options: ExecutionOptions | undefined
  /** What happened before the operation was created, if its work was already running. */
  readonly prior?: PriorRun | undefined
}

export interface PriorRun {
  readonly startedAt: Reading | undefined
  readonly attemptStartedAt: Reading | undefined
  /** Attempts that failed before the one that is running. */
  readonly failures: number
  readonly repetition: Repetition | undefined
  /** The identity that contexts of earlier attempts already share. */
  readonly operation: OperationInfo | undefined
}

export const DEFAULT_RUNTIME: ExecutionRuntime = Object.freeze({
  time: systemTimeSource,
  random: systemRandom,
  generateId: Symbol,
  observers: undefined,
})

function resolveRuntime(
  services: Partial<ExecutionRuntime> | undefined,
  inherited: ExecutionRuntime | undefined,
): ExecutionRuntime {
  const parent = inherited ?? DEFAULT_RUNTIME
  if (services === undefined) return parent
  return Object.freeze({
    time: services.time ?? parent.time,
    random: services.random ?? parent.random,
    generateId: services.generateId?.bind(services) ?? parent.generateId,
    observers: services.observers ?? parent.observers,
  })
}

type Project<Result> = (outcome: ClassifiedOutcome<unknown>) => Settling<Result>

/** Starts one logical operation and returns the means to follow and cancel it. */
export function start(execution: Execution): ExecutionHandle<unknown> {
  return new OperationRun(execution).start()
}

/** Runs one logical operation to its outcome, which `project` turns into the result. */
export function run<Result>(execution: Execution, project: Project<Result>): Promise<Result> {
  return promised(() => {
    const operation = new OperationRun(execution)
    return operation.isIndependent
      ? operation.settle(project)
      : operation.start().outcome.then(project)
  })
}

interface ObserverSources {
  readonly runtime: ExecutionRuntime
  readonly plan: Plan
  readonly options: ExecutionOptions
}

function hasObservers({ runtime, plan, options }: ObserverSources): boolean {
  return (
    count(runtime.observers) !== 0 || plan.observers.length !== 0 || count(options.observers) !== 0
  )
}

function count(observers: readonly LifecycleObserver[] | undefined): number {
  return observers === undefined ? 0 : observers.length
}

/**
 * The clock costs as much as the rest of a short operation, so skip it when nothing could ask
 * for the reading. A supplied clock can tell when it is read.
 */
function readStart(time: ExecutionRuntime['time'], canRead: boolean): Reading | undefined {
  return canRead || time !== systemTimeSource ? readClock(time) : undefined
}

function observersOf({ runtime, plan, options }: ObserverSources): readonly LifecycleObserver[] {
  return [...(runtime.observers ?? []), ...plan.observers, ...(options.observers ?? [])]
}

/** Whether the work or a policy could read when the operation started. */
export function canAsk({ isPrivate }: Plan, work: Work<unknown>): boolean {
  return !isPrivate || work.length !== 0
}

/** The cancellation scope of an operation that something outside it can interrupt. */
function createLimits(
  { parent, signal, deadline }: ExecutionOptions,
  time: ExecutionRuntime['time'],
): CancellationScope | undefined {
  if (parent === undefined && signal === undefined && deadline === undefined) return undefined
  const parentScope = parent && scopeOf(parent)
  if (parent && !parentScope) throw new TypeError('Expected a parent execution context')
  return createCancellationScope({ parent: parentScope?.cancellation, signal, deadline, time })
}

/** One logical operation, from its start until its scopes are released. */
export class OperationRun extends Extent implements OperationServices, LayerCall {
  readonly runtime: ExecutionRuntime
  readonly publisher: LifecyclePublisher | undefined
  readonly history: AttemptHistory<unknown>
  readonly classifications: OperationClassification
  readonly work: Work<unknown>
  readonly classifiers: readonly OutcomeClassifier[]
  readonly onDiagnostic: ExecutionDiagnosticHandler | undefined
  /**
   * Whether nothing outside the operation can cancel or follow it. Its layers then decide
   * its outcome alone, so no wait has to race against its cancellation.
   */
  readonly isIndependent: boolean
  readonly #semantics: OperationSemantics
  readonly #options: ExecutionOptions
  // Copied, because the options could change before anything reads the operation's identity.
  readonly #name: string | undefined
  readonly #dependency: string | undefined
  readonly #plan: Plan
  /** Attributes of the operation itself, before any policy overrides them. */
  readonly attributes: Attributes
  readonly #parent: ExecutionContext | undefined
  readonly #id: symbol | undefined
  readonly #startedAt: Reading | undefined
  readonly #prior: PriorRun | undefined
  #info: OperationInfo | undefined
  #storage: OperationStorage | undefined
  #children: OperationServices['children'] | undefined
  #quiescence: ReturnType<typeof createQuiescence> | undefined
  /** The outermost scope. Absent until the operation begins. */
  #root: OperationScope | undefined
  #rootContext: ExecutionContext | undefined
  #rootHasReturned = false
  #isSettled = false
  /** Whether no policy has continued again. A call can end before it makes any attempt. */
  #isFirstEntry = true

  constructor({ plan, work: input, options = NO_OPTIONS, prior }: Execution) {
    const { parent } = options
    const onDiagnostic = readDiagnosticHandler(options)
    const { semantics, work } = resolveOperation(input, {
      override: options.semantics,
      demanding: plan.demanding,
    })
    const runtime = resolveRuntime(options.runtime, parent?.runtime)
    const { time } = runtime
    const id = createId(runtime)
    const classifiers = options.classifiers ?? NO_CLASSIFIERS
    const isObserved = onDiagnostic !== undefined || hasObservers({ runtime, plan, options })
    const canReadStart = isObserved || classifiers.length !== 0 || canAsk(plan, work)
    const startedAt = prior ? prior.startedAt : readStart(time, canReadStart)
    const cancellation = createLimits(options, time)
    super(undefined, { cancellation })
    this.work = work
    this.#semantics = semantics
    this.#options = options
    this.#name = options.name
    this.#dependency = options.dependency
    this.#plan = plan
    this.#parent = parent
    this.attributes = options.attributes ?? parent?.attributes ?? EMPTY_ATTRIBUTES
    this.runtime = runtime
    this.#id = id
    this.#startedAt = startedAt
    this.classifiers = classifiers
    this.onDiagnostic = onDiagnostic
    this.#prior = prior
    this.#info = prior?.operation
    this.history = new AttemptHistory(semantics)
    if (prior) this.history.resume(prior.failures)
    this.classifications = new OperationClassification(this)
    this.publisher = isObserved
      ? createLifecyclePublisher(this.operation, {
          observers: observersOf({ runtime, plan, options }),
          onDiagnostic,
          wallTimeOnEveryEvent: options.wallTimeOnEveryEvent,
          settlement: options.settlement,
          clock: time,
        })
      : undefined
    this.isIndependent = cancellation === undefined && !isObserved
  }

  get operation(): OperationInfo {
    this.#info ??= Object.freeze({
      id: this.#id ?? Symbol(),
      ...(this.#parent && { parentId: this.#parent.operation.id }),
      name: this.#name,
      dependency: this.#dependency,
      semantics: this.#semantics,
      startedAt: instantOf(this.#startedAt ?? readClock(this.runtime.time)),
    })
    return this.#info
  }

  get storage(): OperationStorage {
    this.#storage ??= new OperationStorage()
    return this.#storage
  }

  get children(): OperationServices['children'] {
    this.#children ??= new Set()
    return this.#children
  }

  get isSettled(): boolean {
    return this.#isSettled
  }

  get outstandingWork(): number {
    let total = this.history.outstandingWork
    if (this.#children) for (const child of this.#children) total += child.outstandingWork
    return total
  }

  // The operation is itself the call that enters its outermost layer.
  get services(): OperationServices {
    return this
  }

  get caller(): undefined {
    return undefined
  }

  get extent(): Extent {
    return this
  }

  get attemptType(): undefined {
    return undefined
  }

  get delivery(): undefined {
    return undefined
  }

  get repetition(): Repetition | undefined {
    return this.#prior?.repetition
  }

  continuedAgain(): void {
    this.#isFirstEntry = false
  }

  readStart(): Reading | undefined {
    if (this.#prior && this.history.nextNumber === this.#prior.failures + 1) {
      return this.#prior.attemptStartedAt
    }
    if (this.#startedAt === undefined) return undefined
    // Nothing but the kernel runs before the first attempt, so one reading serves both.
    const isFirst = this.#isFirstEntry && this.history.nextNumber === 1 && this.#plan.isPrivate
    return isFirst && typeof this.#startedAt === 'number'
      ? this.#startedAt
      : readClock(this.runtime.time)
  }

  contextWith(attributes: Attributes): ExecutionContext | undefined {
    if (this.#root === undefined) return undefined
    if (attributes !== this.attributes) return new OperationContextView(this.#root, attributes)
    this.#rootContext ??= new OperationContextView(this.#root, attributes)
    return this.#rootContext
  }

  cleanupFailed(subject: ScopeSubject, error: unknown): void {
    this.publisher?.cleanupFailed(subject)
    reportCleanupFailure(subject, this.#report(error))
  }

  policyFailed(policy: PolicyInfo, error: unknown): void {
    reportPolicyFailure(policy, this.#report(error))
  }

  #report(error: unknown): Parameters<typeof reportPolicyFailure>[1] {
    return { options: this.#options, error, operationId: this.operation.id }
  }

  start(): ExecutionHandle<unknown> {
    this.#quiescence = createQuiescence(this.runtime.time)
    const handle = createHandle(this, {
      outcome: this.#race(),
      quiescence: this.#quiescence,
    })
    if (this.#parent) scopeOf(this.#parent)?.attach(handle)
    return handle
  }

  cancel(reason: unknown): void {
    if (!this.#isSettled) this.cancellation.cancel(reason)
  }

  /** Settles with whatever the layers answer. Only an independent operation can. */
  settle<Result>(project: Project<Result>): Settling<Result> {
    return this.#runLayers((outcome) => project(this.#conclude(outcome)))
  }

  /** Like `settle`, for work that is already running. */
  join<Result>(project: Project<Result>): JoinedAttempt<Result> {
    return this.#plan.layer.join(this, (outcome) => project(this.#conclude(outcome)))
  }

  #conclude(outcome: Outcome<unknown>): ClassifiedOutcome<unknown> {
    const result = this.#classify(outcome)
    this.#settlementEnded()
    return result
  }

  #runLayers<Result>(complete: (outcome: Outcome<unknown>) => Settling<Result>): Settling<Result> {
    return this.#plan.layer.run(this, complete)
  }

  /** Settles with the first of an answer from the layers and an interruption. */
  async #race(): Promise<ClassifiedOutcome<unknown>> {
    const { publisher } = this
    try {
      if (publisher) {
        whenCancelled(this.cancellation, (source) => {
          if (!this.#isSettled) publisher.scopeCancelled(source)
        })
        publisher.operationStarted()
      }
      const outcome = this.interrupted ?? (await this.#untilAnswered())
      // The scope can be interrupted after the layers answer but before this resumes.
      return Object.freeze(this.#classify(this.interrupted ?? outcome))
    } finally {
      this.#settlementEnded()
    }
  }

  #untilAnswered(): Promise<Outcome<unknown>> {
    const { cancellation } = this
    const interruption = new Promise<Outcome<unknown>>((resolve) => {
      whenCancelled(cancellation, () => {
        const { interrupted } = this
        if (interrupted) resolve(interrupted)
      })
    })
    // The race gives policies that stop at once the turns to report how they ended first.
    return Promise.race([interruption, promised(() => this.#runLayers((outcome) => outcome))])
  }

  #classify(outcome: Outcome<unknown>): ClassifiedOutcome<unknown> {
    const { publisher, classifications, history } = this
    const attributes = this.attributes
    this.#isSettled = true
    // A policy can answer while work it started is still running.
    if (history.outstandingWork !== 0) {
      cancelLazily(
        this.cancellation,
        () => new CancellationError('The operation settled before this work finished'),
      )
    }
    const result = classifications.ofOperation(outcome, attributes)
    publisher?.operationSettled({ outcome, classification: result.classification, attributes })
    return result
  }

  /** Call once settlement is published, or has failed. */
  #settlementEnded(): void {
    if (this.#isSettled) this.#releaseWhenDone()
    else this.close()
  }

  rootOpened(scope: OperationScope): void {
    this.#root = scope
  }

  /** The outermost scope must also wait for settlement, which may come before or after. */
  rootReturned(): void {
    this.#rootHasReturned = true
    this.#releaseWhenDone()
  }

  #releaseWhenDone(): void {
    if (!this.#isSettled || (this.#root && !this.#rootHasReturned)) return
    this.close()
    if (this.#root) this.#root.release()
    else this.#finish()
  }

  rootReleased(): void {
    if (this.publisher === undefined && this.#quiescence === undefined) return
    // Callers of the outcome hear about it before anything that follows settlement.
    void Promise.resolve().then(() => this.#finish())
  }

  #finish(): void {
    this.#quiescence?.finish()
    this.publisher?.operationQuiescent()
  }
}

function createHandle(
  operation: OperationRun,
  {
    outcome,
    quiescence: { quiescence, waitForQuiescence },
  }: {
    readonly outcome: ExecutionHandle<unknown>['outcome']
    readonly quiescence: ReturnType<typeof createQuiescence>
  },
): ExecutionHandle<unknown> {
  return Object.freeze({
    operationId: operation.operation.id,
    cancel: (reason?: unknown): void => operation.cancel(reason),
    outcome,
    get outstandingWork(): number {
      return operation.outstandingWork
    },
    quiescence,
    waitForQuiescence,
  })
}
