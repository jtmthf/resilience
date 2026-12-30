import type { CancellationScope } from '@resiliencejs/cancellation'
import { createStartedScope, finishScope, whenCancelled } from '@resiliencejs/cancellation/internal'
import type { Duration } from '@resiliencejs/time'
import {
  startSystemTimer,
  systemDeadline,
  systemMonotonicNanoseconds,
} from '@resiliencejs/time/internal'
import { systemTimeSource } from '@resiliencejs/time/system'
import {
  classifyWork,
  defaultClassification,
  withClassification,
  type ClassifiedWork,
} from './classifier.js'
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
import type { ClassifiedOutcome } from './classification.js'
import { answerOf, type Repetition } from './reaction.js'
import { denialReason, evidenceOfFailures } from './repetition.js'
import type { AttemptScope, JoinedAttempt, PriorLimit, RuntimePolicy } from './layer.js'
import { resolveOperation, type Operation } from './operation.js'
import { applicationFailure, success, type Outcome, type WorkOutcome } from './outcome.js'
import type { Plan } from './plan.js'
import { attribute } from './policy-invocation.js'
import { DEFAULT_RUNTIME } from './runtime.js'
import type { Settling } from './settling.js'
import { followWork } from './turns.js'
import { callWork } from './work.js'

/** Runs one logical operation to the value of its work or of a policy, rejecting without one. */
export function runToValue(execution: Execution): Promise<unknown> {
  if (!canDefer(execution)) return run(execution, unwrap)
  try {
    // Without a limit that it needs, a policy has to report what went wrong.
    return new DeferredRun(execution).run() ?? run(execution, unwrap)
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
 * a policy has to act or the work reads its context. Under a limit, the context has a signal and
 * deadline without one.
 */
class DeferredRun {
  readonly plan: Plan
  readonly operation: Operation<unknown>
  readonly options: ExecutionOptions
  readonly startedAt: number | undefined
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

  readClock(): number | undefined {
    return this.#isTimed ? systemMonotonicNanoseconds() : undefined
  }

  /** Creates the operation around an attempt that is already running. */
  join({ number, startedAt, repetition, priorLimit }: DeferredAttempt): JoinedAttempt<unknown> {
    const operation = new OperationRun({
      plan: this.plan,
      work: this.operation,
      options: this.options,
      prior: {
        startedAt: this.startedAt,
        attemptStartedAt: startedAt,
        failures: number - 1,
        repetition,
        limit: priorLimit,
        operation: this.#created?.operation,
      },
    })
    // The context of an attempt that was repeated can still be read for the first time.
    this.#created = operation
    return operation.join(unwrap)
  }

  /** Returns undefined, without calling the work, if the limit that it needs cannot be started. */
  // Most operations end with their first attempt, for which a callback costs less than the
  // frame of an async function.
  run(): Promise<unknown> | undefined {
    const { budget } = this.plan
    if (budget !== undefined) {
      const scope = this.#startLimit(budget)
      return scope && this.#runWithin(scope)
    }
    const attempt = new DeferredAttempt(this, FIRST)
    return followWork(attempt.invoke(), (outcome) => this.#settle(attempt, classifyWork(outcome)))
  }

  /** Runs the work within the limit of the policy next to it. */
  #runWithin(scope: CancellationScope): Promise<unknown> {
    return new Promise((resolve, reject) => {
      const attempt = new DeferredAttempt(this, { ...FIRST, limit: { scope, resolve, reject } })
      whenCancelled(scope, (source) => {
        if (source === 'deadline') attempt.interrupted()
      })
      void followWork(attempt.invoke(), (outcome) => {
        try {
          this.#settleWithin(attempt, classifyWork(outcome))
        } catch (error) {
          reject(error)
        }
      })
    })
  }

  /** Returns an active limit, or undefined if the clock failed or the budget has run out. */
  #startLimit(budget: Duration): CancellationScope | undefined {
    let scope: CancellationScope | undefined
    try {
      const limits = { start: this.startedAt ?? systemMonotonicNanoseconds(), budget }
      scope = createStartedScope({
        deadline: systemDeadline(limits),
        time: systemTimeSource,
        arm: (expire) => startSystemTimer(limits, expire),
      })
      // A budget can be shorter than the time that it took to get here.
      if (scope.cancellation === undefined) return scope
    } catch {
      scope?.dispose()
    }
    return undefined
  }

  #settleWithin(attempt: DeferredAttempt, outcome: ClassifiedWork): void {
    const answer = attempt.joinedWhileRunning ? undefined : this.#answer(outcome)
    if (answer && attempt.finishInTime()) attempt.resolve(unwrap(answer))
    else void attempt.settle(outcome)
  }

  #settle(attempt: DeferredAttempt, outcome: ClassifiedWork): Settling<unknown> {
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
    { outcome: first, repetition }: { outcome: ClassifiedWork; repetition: Repetition },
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
        const called = attempt.invoke()
        // Awaiting `followWork` instead would settle each repeated attempt a turn later (ADR 0020).
        outcome = classifyWork(
          called instanceof Promise ? success(await called) : await Promise.resolve(called),
        )
      } catch (error) {
        outcome = classifyWork(applicationFailure(error))
      }
      const answer = this.#conclude(attempt, outcome)
      if (answer) return unwrap(answer)
      if (attempt.joinedWhileRunning || !this.#canRepeat(outcome)) return attempt.settle(outcome)
    }
  }

  /** Ends an attempt with the answer of the policies, unless something has to act on it. */
  #conclude(attempt: DeferredAttempt, outcome: ClassifiedWork): Outcome<unknown> | undefined {
    if (attempt.joinedWhileRunning) return undefined
    attempt.conclude()
    return this.#answer(outcome)
  }

  /** Lets the kernel repeat failed work if the policy next to it and its semantics allow that. */
  #startRepeating(outcome: ClassifiedWork): Repetition | undefined {
    if (!this.#canRepeat(outcome)) return undefined
    const denial = denialReason(this.operation.semantics, evidenceOfFailures(1))
    return denial === undefined ? this.plan.innermostReaction?.repeat?.(DEFAULT_RUNTIME) : undefined
  }

  /** Whether the work failed and the policy next to it has yet to decide what follows. */
  #canRepeat(outcome: ClassifiedWork): boolean {
    const { innermostReaction } = this.plan
    return (
      outcome.kind === 'failure' &&
      innermostReaction !== undefined &&
      answerOf(innermostReaction, outcome) === undefined
    )
  }

  /** What the policies make of the outcome, or undefined if one of them has to act. */
  #answer(first: ClassifiedWork): Outcome<unknown> | undefined {
    let received: ClassifiedOutcome<unknown> = first
    /** What the last policy supplied, which only a policy around it needs classified. */
    let supplied: { readonly outcome: Outcome<unknown>; readonly policy: RuntimePolicy } | undefined
    for (const { policy, reaction } of this.plan.innermostFirst) {
      if (reaction === undefined) return undefined
      if (supplied) received = classifySupplied(supplied.outcome, supplied.policy)
      supplied = undefined
      const outcome = answerOf(reaction, received)
      if (outcome === undefined) return undefined
      // The full path also recognizes earlier outcomes, which only a policy that acts can have
      // (ADR 0020).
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

function nextDelay(repetition: Repetition, outcome: ClassifiedWork): Duration | undefined {
  try {
    return repetition.next(outcome)
  } catch {
    // It throws the same error again when the policy takes over.
    return undefined
  }
}

const FIRST = { number: 1, repetition: undefined, limit: undefined }

interface AttemptOptions {
  readonly number: number
  readonly repetition: Repetition | undefined
  readonly limit?: PriorLimit | undefined
}

/** One call to the work, which joins an operation only if something needs one. */
class DeferredAttempt {
  readonly #operation: DeferredRun
  readonly startedAt: number | undefined
  readonly number: number
  repetition: Repetition | undefined
  readonly #limit: PriorLimit | undefined
  #joined: JoinedAttempt<unknown> | undefined
  /**
   * How far the attempt has got. Its scope is closed once it has `returned`, by returning a
   * plain value or throwing. Once `concluded`, an operation can only describe it.
   */
  #progress: 'running' | 'returned' | 'concluded' = 'running'

  constructor(operation: DeferredRun, { number, repetition, limit }: AttemptOptions) {
    this.#operation = operation
    // Nothing runs between the start of the operation and its first attempt.
    this.startedAt = number === 1 ? operation.startedAt : operation.readClock()
    this.number = number
    this.repetition = repetition
    this.#limit = limit
  }

  /** Bounds the attempt, so that work can read its signal and deadline without an operation. */
  get limit(): CancellationScope | undefined {
    return this.#limit?.scope
  }

  /** The limit for an operation that joins, unless the caller already has its answer. */
  get priorLimit(): PriorLimit | undefined {
    return this.#progress === 'concluded' ? undefined : this.#limit
  }

  /** Whether an operation was created around the attempt in time to decide what follows it. */
  get joinedWhileRunning(): boolean {
    return this.#joined !== undefined && this.#progress !== 'concluded'
  }

  /** Call once the policies have received the outcome without an operation. */
  conclude(): void {
    this.#progress = 'concluded'
  }

  /**
   * Ends a limited attempt that has its answer, and returns whether it was in time. If not, the
   * operation has joined to decide what follows.
   */
  finishInTime(): boolean {
    if (this.#limit === undefined) return true
    // Ending the scope runs the application's abort listeners, for which this is over.
    this.#progress = 'concluded'
    try {
      if (finishScope(this.#limit.scope)) return true
    } catch {
      // Settling reads the clock again, and reports the error if it is still failing.
    }
    this.#progress = 'running'
    return false
  }

  /** Gives the caller of a limited attempt its answer. */
  resolve(answer: Settling<unknown>): void {
    this.#limit?.resolve(answer)
  }

  /** Creates the operation once the limit has expired, because its policies have to act. */
  interrupted(): void {
    this.#progress = 'running'
    this.#joined ??= this.#operation.join(this)
  }

  get scope(): AttemptScope {
    this.#joined ??= this.#operation.join(this)
    const { attempt } = this.#joined
    if (this.#progress !== 'running') attempt.close()
    return attempt
  }

  /** Calls the work, closing the attempt if that finished it. */
  invoke(): Promise<unknown> | WorkOutcome {
    const { operation, options } = this.#operation
    const context = new AttemptContextView(this, options.attributes ?? EMPTY_ATTRIBUTES)
    const called = callWork(operation.work, context)
    if (!(called instanceof Promise)) {
      // The operation has to check the limit again once the attempt settles, a turn from now.
      if (this.#limit) this.#joined ??= this.#operation.join(this)
      this.#progress = 'returned'
      this.#joined?.attempt.close()
    }
    return called
  }

  /**
   * Continues with the policies of the operation, creating it if nothing has yet. The caller of a
   * limited attempt receives the result from its limit, so ignore what this returns for one.
   */
  settle(outcome: WorkOutcome): Settling<unknown> {
    this.#joined ??= this.#operation.join(this)
    return this.#joined.settle(outcome)
  }
}
