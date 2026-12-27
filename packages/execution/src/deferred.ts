import { systemTimeSource } from '@resiliencejs/time/system'
import { COMPLETED, defaultClassification, FAILED, withClassification } from './classifier.js'
import { AttemptContextView } from './context-view.js'
import {
  canAsk,
  EMPTY_ATTRIBUTES,
  NO_OPTIONS,
  OperationRun,
  readDiagnosticHandler,
  run,
  type Execution,
  type ExecutionOptions,
} from './launch.js'
import type { Classification, ClassifiedOutcome } from './classification.js'
import type { Repetition } from './reaction.js'
import { denialReason, evidenceOfFailures } from './repetition.js'
import type { Duration } from '@resiliencejs/time'
import type { AttemptScope, JoinedAttempt, RuntimePolicy } from './layer.js'
import { resolveOperation, type Operation } from './operation.js'
import type { AttemptOutcome, Outcome } from './outcome.js'
import type { Plan } from './plan.js'
import { attribute } from './policy-invocation.js'
import { readClock, type Reading } from './reading.js'
import { DEFAULT_RUNTIME } from './runtime.js'
import type { Settling } from './settling.js'
import { pendingResult } from './work.js'

/** Runs one logical operation to the value of its work or of a policy, rejecting without one. */
export function runToValue(execution: Execution): Promise<unknown> {
  if (!canDefer(execution)) return run(execution, unwrap)
  try {
    return new DeferredRun(execution).run()
  } catch (error) {
    return Promise.reject(error)
  }
}

function unwrap(outcome: Outcome<unknown>): Settling<unknown> {
  // Throwing here would look like a failure of the layer that delivered the outcome.
  return outcome.kind === 'success' ? outcome.value : Promise.reject(outcome.error)
}

/** Whether nothing could tell that the operation begins only once something needs it. */
function canDefer({ plan, options }: Execution): boolean {
  if (!plan.isDeferrable) return false
  if (options === undefined) return true
  return (
    options.parent === undefined &&
    options.signal === undefined &&
    options.deadline === undefined &&
    options.runtime === undefined &&
    options.classifiers === undefined &&
    options.observers === undefined &&
    readDiagnosticHandler(options) === undefined
  )
}

/**
 * Calls the work before creating the operation around it. Most work succeeds at once without
 * reading its context, and then no policy has anything to do. The operation is created when
 * the work reads its context or a policy has to act.
 */
class DeferredRun {
  readonly plan: Plan
  readonly operation: Operation<unknown>
  readonly options: ExecutionOptions
  readonly startedAt: Reading | undefined
  readonly #isTimed: boolean
  /** The latest operation created, whose identity any other must share. */
  #created: OperationRun | undefined

  constructor({ plan, work, options }: Execution) {
    this.plan = plan
    this.operation = resolveOperation(work, {
      override: options?.semantics,
      demanding: plan.demanding,
    })
    // Copied, because the options could change before the operation is created.
    this.options = options
      ? { name: options.name, dependency: options.dependency, attributes: options.attributes }
      : NO_OPTIONS
    this.#isTimed = canAsk(plan, this.operation.work)
    this.startedAt = this.readClock()
  }

  readClock(): Reading | undefined {
    return this.#isTimed ? readClock(systemTimeSource) : undefined
  }

  /** Creates the operation around an attempt that is already running. */
  join({ number, startedAt, repetition }: DeferredAttempt): JoinedAttempt<unknown> {
    const operation = new OperationRun({
      plan: this.plan,
      work: this.operation,
      options: this.options,
      prior: {
        startedAt: this.startedAt,
        attemptStartedAt: startedAt,
        failures: number - 1,
        repetition,
        operation: this.#created?.operation,
      },
    })
    // The context of an attempt that was repeated can still be read for the first time.
    this.#created = operation
    return operation.join(unwrap)
  }

  // Most operations end with their first attempt, for which a callback costs less than the
  // frame of an async function.
  run(): Promise<unknown> {
    const attempt = new DeferredAttempt(this, FIRST)
    return attempt.invoke().then(
      (value) => this.#settle(attempt, completed(value)),
      (error: unknown) => this.#settle(attempt, failed(error)),
    )
  }

  #settle(attempt: DeferredAttempt, outcome: WorkOutcome): Settling<unknown> {
    const answer = this.#conclude(attempt, outcome)
    if (answer) return unwrap(answer)
    const repetition = attempt.joinedWhileRunning ? undefined : this.#startRepeating(outcome)
    if (repetition === undefined) return attempt.settle(outcome)
    attempt.repetition = repetition
    return this.#repeat(attempt, { outcome, repetition })
  }

  /** Repeats failed work until the outcome is final or the operation has to take over. */
  async #repeat(
    earlier: DeferredAttempt,
    { outcome: first, repetition }: { outcome: WorkOutcome; repetition: Repetition },
  ): Promise<unknown> {
    let attempt = earlier
    let outcome = first
    for (;;) {
      // A policy that gives no delay reaches the same decision again, and reports it.
      const delay = nextDelay(repetition, outcome)
      if (delay === undefined) return attempt.settle(outcome)
      const wait = repetition.advance(delay)
      if (wait) await wait
      attempt = new DeferredAttempt(this, { number: attempt.number + 1, repetition })
      try {
        outcome = completed(await attempt.invoke())
      } catch (error) {
        outcome = failed(error)
      }
      const answer = this.#conclude(attempt, outcome)
      if (answer) return unwrap(answer)
      if (attempt.joinedWhileRunning || !this.#canRepeat(outcome)) return attempt.settle(outcome)
    }
  }

  /** Ends an attempt with the answer of the policies, unless something has to act on it. */
  #conclude(attempt: DeferredAttempt, outcome: WorkOutcome): Outcome<unknown> | undefined {
    if (attempt.joinedWhileRunning) return undefined
    attempt.conclude()
    return this.#answer(outcome)
  }

  /** Lets the kernel repeat failed work if the policy next to it and its semantics allow that. */
  #startRepeating(outcome: WorkOutcome): Repetition | undefined {
    if (!this.#canRepeat(outcome)) return undefined
    const denial = denialReason(this.operation.semantics, evidenceOfFailures(1))
    return denial === undefined ? this.plan.innermostReaction?.repeat?.(DEFAULT_RUNTIME) : undefined
  }

  /** Whether the work failed and the policy next to it has yet to decide what follows. */
  #canRepeat(outcome: WorkOutcome): boolean {
    return (
      outcome.kind === 'failure' && this.plan.innermostReaction?.answer?.(outcome) === undefined
    )
  }

  /** What the policies make of the outcome, or undefined if one of them has to act. */
  #answer(first: WorkOutcome): Outcome<unknown> | undefined {
    let received: ClassifiedOutcome<unknown> = first
    /** What the last policy supplied, which only a policy around it needs classified. */
    let supplied: { readonly outcome: Outcome<unknown>; readonly policy: RuntimePolicy } | undefined
    for (const { policy, reaction } of this.plan.innermostFirst) {
      if (reaction?.respond === undefined) continue
      if (supplied) received = classifySupplied(supplied.outcome, supplied.policy)
      supplied = undefined
      const outcome: Outcome<unknown> | undefined = reaction.answer?.(received)
      if (outcome === undefined) return undefined
      if (outcome !== received) supplied = { outcome, policy }
    }
    return supplied ? supplied.outcome : received
  }
}

function classifySupplied(
  outcome: Outcome<unknown>,
  { name, instance }: RuntimePolicy,
): ClassifiedOutcome<unknown> {
  const attributed = attribute(outcome, { id: Symbol(), name, instance })
  return withClassification(attributed, defaultClassification(attributed, true))
}

/** The outcome of invoked work, classified as it is without classifiers. */
type WorkOutcome = AttemptOutcome<unknown> & { readonly classification: Classification }

function completed(value: unknown): WorkOutcome {
  return { kind: 'success', value, classification: COMPLETED }
}

function failed(error: unknown): WorkOutcome {
  return { kind: 'failure', failureSource: 'application', error, classification: FAILED }
}

function nextDelay(repetition: Repetition, outcome: WorkOutcome): Duration | undefined {
  try {
    return repetition.next(outcome)
  } catch {
    // It throws the same error again when the policy takes over.
    return undefined
  }
}

const FIRST = { number: 1, repetition: undefined }

/** One call to the work, which joins an operation only if something needs one. */
class DeferredAttempt {
  readonly #operation: DeferredRun
  readonly startedAt: Reading | undefined
  readonly number: number
  repetition: Repetition | undefined
  #joined: JoinedAttempt<unknown> | undefined
  /**
   * How far the attempt has got. Its scope is closed once it has `returned`, by returning a
   * plain value or throwing. Once `concluded`, an operation can only describe it.
   */
  #progress: 'running' | 'returned' | 'concluded' = 'running'

  constructor(
    operation: DeferredRun,
    { number, repetition }: { number: number; repetition: Repetition | undefined },
  ) {
    this.#operation = operation
    // Nothing runs between the start of the operation and its first attempt.
    this.startedAt = number === 1 ? operation.startedAt : operation.readClock()
    this.number = number
    this.repetition = repetition
  }

  /** Whether an operation was created around the attempt in time to decide what follows it. */
  get joinedWhileRunning(): boolean {
    return this.#joined !== undefined && this.#progress !== 'concluded'
  }

  /** Call once the policies have received the outcome without an operation. */
  conclude(): void {
    this.#progress = 'concluded'
  }

  get scope(): AttemptScope {
    this.#joined ??= this.#operation.join(this)
    const { attempt } = this.#joined
    if (this.#progress !== 'running') attempt.close()
    return attempt
  }

  /** Calls the work and returns a native promise of its value. */
  invoke(): Promise<unknown> {
    const { operation, options } = this.#operation
    const { work } = operation
    let promise: Promise<unknown>
    try {
      const value = work(new AttemptContextView(this, options.attributes ?? EMPTY_ATTRIBUTES))
      const pending = pendingResult(value)
      if (pending) return pending
      promise = Promise.resolve(value)
    } catch (error) {
      promise = Promise.reject(error)
    }
    // It still settles in a turn of its own, as it would after a promise.
    this.#progress = 'returned'
    this.#joined?.attempt.close()
    return promise
  }

  /** Continues with the policies of the operation, creating it if nothing has yet. */
  settle(outcome: AttemptOutcome<unknown>): Settling<unknown> {
    this.#joined ??= this.#operation.join(this)
    return this.#joined.settle(outcome)
  }
}
