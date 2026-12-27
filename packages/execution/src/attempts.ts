import type { CancellationScope } from '@resilience/cancellation'
import type { Classification, ClassifiedOutcome, CompletionCertainty } from './classification.js'
import { UnsafeRepetitionError } from './errors.js'
import type { AttemptOutcome } from './outcome.js'
import type { ContinuationEligibility } from './policy.js'
import { checkRepetition, hadNoEffect, type AttemptEvidence } from './repetition.js'
import { whenCancelled } from './scope.js'
import type { OperationSemantics } from './semantics.js'

const OUTSTANDING: AttemptEvidence = Object.freeze({ status: 'outstanding' })

/** One reservation to invoke the work, which stays unfinished until it settles or is withdrawn. */
export class AttemptRecord {
  #wasInvoked = false
  readonly #isAwaited: () => boolean

  /** `isAwaited` reports whether the call that made the reservation is still waiting. */
  constructor(isAwaited: () => boolean) {
    this.#isAwaited = isAwaited
  }

  /** Whether the call that made the reservation stopped waiting for its result. */
  get isAbandoned(): boolean {
    return !this.#isAwaited()
  }

  /** Whether the work began, after which it may have had an effect. */
  get wasInvoked(): boolean {
    return this.#wasInvoked
  }

  /** Call immediately before the work runs. */
  invoke(): void {
    this.#wasInvoked = true
  }
}

/** The actual result of invoked work, even if its caller stopped waiting. */
export interface SettledAttempt<T> {
  readonly outcome: ClassifiedOutcome<T>
  /** Its position in the order in which attempts finished. */
  readonly position: number
}

/**
 * The one result that a wait reports for both: the first success or, without
 * one, the last to finish. Any grouping or order of the same results gives the
 * same answer, so the others can be released.
 */
function preferred<T>(
  left: SettledAttempt<T> | undefined,
  right: SettledAttempt<T> | undefined,
): SettledAttempt<T> | undefined {
  if (!left || !right) return left ?? right
  const succeeded = isSuccess(left)
  if (succeeded !== isSuccess(right)) return succeeded ? left : right
  const [earlier, later] = left.position < right.position ? [left, right] : [right, left]
  return succeeded ? earlier : later
}

function isSuccess({ outcome }: SettledAttempt<unknown>): boolean {
  return outcome.kind === 'success' && outcome.classification.failureCategory === undefined
}

/**
 * What an interruptible call would give up if it were interrupted. Results also
 * count as delivered by every interruptible call that encloses it.
 */
export class AttemptDelivery<T> {
  readonly #enclosing: AttemptDelivery<T> | undefined
  #result: SettledAttempt<T> | undefined

  constructor(enclosing: AttemptDelivery<T> | undefined) {
    this.#enclosing = enclosing
  }

  /** The delivered result that a later wait would report. */
  get result(): SettledAttempt<T> | undefined {
    return this.#result
  }

  receive(attempt: SettledAttempt<T>): void {
    this.#result = preferred(this.#result, attempt)
    this.#enclosing?.receive(attempt)
  }
}

/** One wait for the attempts that were abandoned and unfinished when it began. */
interface LateWait<T> {
  readonly pending: Set<AttemptRecord>
  result: SettledAttempt<T> | undefined
  readonly resolve: (result: SettledAttempt<T> | undefined) => void
}

/**
 * The attempts of one logical operation, and the only authority to start another.
 * Its size depends on unfinished attempts and current waits, not on how many
 * attempts have finished.
 */
export class AttemptHistory<T> {
  readonly #semantics: OperationSemantics
  readonly #unfinished = new Set<AttemptRecord>()
  /** Results that are being published, before their calls receive or abandon them. */
  readonly #settling = new Map<AttemptRecord, SettledAttempt<T>>()
  readonly #waits = new Set<LateWait<T>>()
  /** Every distinct certainty among settled attempts, which is all the evidence they give. */
  readonly #certainties = new Map<CompletionCertainty, AttemptEvidence>()
  /** The settled outcome that rules out every further attempt. */
  #blocking: ClassifiedOutcome<T> | undefined
  /** Stands for every settled result that its call gave up and no wait has received. */
  #unreceived: SettledAttempt<T> | undefined
  #announced = 0
  #settled = 0

  constructor(semantics: OperationSemantics) {
    this.#semantics = semantics
  }

  check(): ContinuationEligibility {
    const attempts = [...this.#certainties.values()]
    if (this.#unfinished.size !== 0) attempts.push(OUTSTANDING)
    const eligibility = checkRepetition({ semantics: this.#semantics, attempts })
    return eligibility.eligible
      ? eligibility
      : Object.freeze({ ...eligibility, priorOutcome: this.#blocking })
  }

  /** The number that the next attempt to be announced would have. */
  get nextNumber(): number {
    return this.#announced + 1
  }

  /** Assigns the next number, which is never reused even if the work does not run. */
  announce(): number {
    return ++this.#announced
  }

  /** Checks and reserves in one synchronous step, so racing callers cannot both pass. */
  reserve(isAwaited: () => boolean): AttemptRecord | UnsafeRepetitionError {
    const eligibility = this.check()
    if (!eligibility.eligible) {
      return new UnsafeRepetitionError(eligibility.reason, eligibility)
    }
    const record = new AttemptRecord(isAwaited)
    this.#unfinished.add(record)
    return record
  }

  /** The caller must then deliver the result or abandon it, and release the record. */
  settle(
    record: AttemptRecord,
    result: { readonly outcome: AttemptOutcome<T>; readonly classification: Classification },
  ): SettledAttempt<T> {
    const { completionCertainty } = result.classification
    const outcome = { ...result.outcome, classification: result.classification }
    const attempt = { outcome, position: ++this.#settled }
    this.#certainties.set(completionCertainty, { status: 'settled', completionCertainty })
    this.#settling.set(record, attempt)
    this.#finish(record, attempt)
    // Semantics that settled evidence can block never allow overlap, so nothing
    // is outstanding here and this attempt alone caused the denial.
    if (!this.check().eligible) this.#blocking = outcome
    return attempt
  }

  /** Ends the call's use of its record, withdrawing a reservation whose work was never invoked. */
  release(record: AttemptRecord): void {
    this.#settling.delete(record)
    if (!record.wasInvoked) this.#finish(record)
  }

  /** Leaves a result for a later wait, because no current call received it. */
  abandon(attempt: SettledAttempt<T> | undefined): void {
    this.#unreceived = preferred(this.#unreceived, attempt)
  }

  /** Delivers every unreceived result, since a wait's answer supersedes the others. */
  deliverLate(delivery: AttemptDelivery<T> | undefined): void {
    if (this.#unreceived) delivery?.receive(this.#unreceived)
    this.#unreceived = undefined
  }

  /** Number of invoked attempts that have yet to settle. */
  get outstandingWork(): number {
    let count = 0
    for (const { wasInvoked } of this.#unfinished) if (wasInvoked) count++
    return count
  }

  get hasInvokedWork(): boolean {
    return this.#settled !== 0 || this.outstandingWork !== 0
  }

  /** Whether invoked work, finished or not, may have had the operation's intended effect. */
  get mayHaveHadEffect(): boolean {
    return (
      this.outstandingWork !== 0 ||
      [...this.#certainties.values()].some((evidence) => !hadNoEffect(evidence))
    )
  }

  /**
   * Resolves to the first success among abandoned attempts or, once all have
   * finished, the last of their results. Undefined if there are none. The scope
   * must be live, and its interruption leaves the promise pending.
   */
  lateResult(scope: CancellationScope): Promise<ClassifiedOutcome<T> | undefined> {
    const { promise, resolve } = Promise.withResolvers<SettledAttempt<T> | undefined>()
    const pending = new Set(Array.from(this.#unfinished).filter((record) => record.isAbandoned))
    let result = this.#unreceived
    // An observer can start a wait before the interrupted call abandons its result.
    for (const [record, attempt] of this.#settling) {
      if (record.isAbandoned) result = preferred(result, attempt)
    }
    const wait: LateWait<T> = { pending, result, resolve }
    if (!this.#resolveIfDone(wait)) {
      this.#waits.add(wait)
      // Work that never finishes must not accumulate the waits that gave up on it.
      whenCancelled(scope, () => void this.#waits.delete(wait))
    }
    return promise.then((attempt) => attempt?.outcome)
  }

  #finish(record: AttemptRecord, attempt?: SettledAttempt<T>): void {
    this.#unfinished.delete(record)
    for (const wait of this.#waits) {
      if (!wait.pending.delete(record)) continue
      wait.result = preferred(wait.result, attempt)
      if (this.#resolveIfDone(wait)) this.#waits.delete(wait)
    }
  }

  #resolveIfDone({ pending, result, resolve }: LateWait<T>): boolean {
    const isDone = pending.size === 0 || (result !== undefined && isSuccess(result))
    if (isDone) resolve(result)
    return isDone
  }
}
