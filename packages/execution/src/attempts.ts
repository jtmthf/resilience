import type { CancellationScope } from '@resiliencejs/cancellation'
import { whenCancelled } from '@resiliencejs/cancellation/internal'
import type { ClassifiedOutcome } from './classification.js'
import type { ContinuationEligibility } from './policy.js'
import {
  denialReason,
  ELIGIBLE,
  evidenceOfFailures,
  type RepetitionDenialReason,
} from './repetition.js'
import type { OperationSemantics } from './semantics.js'

/** One reservation to invoke the work, which stays unfinished until it settles or is withdrawn. */
export interface AttemptRecord {
  /** Whether the call that made the reservation stopped waiting for its result. */
  readonly isAbandoned: boolean
}

type AttemptState<T> =
  | 'reserved'
  /** The work began, after which it may have had an effect. */
  | 'invoked'
  /** The work finished, but its call has yet to receive or abandon the result. */
  | SettledAttempt<T>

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
 * The attempts of one logical operation, and the only authority to start another once the
 * operation exists. Until then, a deferred run applies the same rule to its failed attempts.
 * Its size depends on unfinished attempts and current waits, not on how many
 * attempts have finished.
 */
export class AttemptHistory<T> {
  readonly #semantics: OperationSemantics
  /** The only attempt in progress. Few operations ever have more, so others spill into a map. */
  #current: AttemptRecord | undefined
  #currentState: AttemptState<T> = 'reserved'
  #others: Map<AttemptRecord, AttemptState<T>> | undefined
  #waits: Set<LateWait<T>> | undefined
  /** The settled outcome that rules out every further attempt. */
  #blocking: ClassifiedOutcome<T> | undefined
  /** Stands for every settled result that its call gave up and no wait has received. */
  #unreceived: SettledAttempt<T> | undefined
  /** Whether a settled attempt had, or may have had, the intended effect. */
  #completed = false
  #uncertain = false
  #announced = 0
  #settled = 0
  /** Reservations and invoked attempts that have yet to settle. */
  #unfinished = 0
  #invoked = 0

  constructor(semantics: OperationSemantics) {
    this.#semantics = semantics
  }

  /** Counts failed attempts that settled before anything recorded them. */
  resume(failures: number): void {
    this.#announced = failures
    this.#settled = failures
    this.#uncertain = evidenceOfFailures(failures).uncertain
  }

  /** Why another attempt would be unsafe right now, if it would be. */
  get denial(): RepetitionDenialReason | undefined {
    return denialReason(this.#semantics, {
      completed: this.#completed,
      uncertain: this.#uncertain,
      outstanding: this.#unfinished !== 0,
    })
  }

  check(): ContinuationEligibility {
    const reason = this.denial
    return reason === undefined
      ? ELIGIBLE
      : Object.freeze({
          eligible: false,
          reason,
          priorOutcome: this.#blocking && Object.freeze(this.#blocking),
        })
  }

  /** The number that the next attempt to be announced would have. */
  get nextNumber(): number {
    return this.#announced + 1
  }

  /** Assigns the next number, which is never reused even if the work does not run. */
  announce(): number {
    return ++this.#announced
  }

  /** Call in the same synchronous step as checking for a denial, so racing calls cannot both pass. */
  reserve(record: AttemptRecord): void {
    this.#unfinished++
    this.#setState(record, 'reserved')
  }

  /** Call immediately before the work runs. */
  invoke(record: AttemptRecord): void {
    this.#invoked++
    this.#setState(record, 'invoked')
  }

  /** The caller must then deliver the result or abandon it, and release the record. */
  settle(record: AttemptRecord, outcome: ClassifiedOutcome<T>): SettledAttempt<T> {
    const { completionCertainty } = outcome.classification
    const attempt = { outcome, position: ++this.#settled }
    if (completionCertainty === 'completed') this.#completed = true
    if (completionCertainty !== 'not-completed') this.#uncertain = true
    this.#unfinished--
    this.#invoked--
    this.#setState(record, attempt)
    this.#finish(record, attempt)
    // Semantics that settled evidence can block never allow overlap, so nothing
    // is outstanding here and this attempt alone caused the denial.
    if (this.denial !== undefined) this.#blocking = outcome
    return attempt
  }

  /** Ends the call's use of its record, withdrawing a reservation whose work was never invoked. */
  release(record: AttemptRecord): void {
    const state = this.#current === record ? this.#currentState : this.#others?.get(record)
    // A failure of the kernel itself can leave an attempt whose result is unknown.
    if (state === 'invoked') return
    if (this.#current === record) {
      this.#current = undefined
      // The state would otherwise hold on to a result that nothing needs.
      this.#currentState = 'reserved'
    } else this.#others?.delete(record)
    if (state !== 'reserved') return
    this.#unfinished--
    this.#finish(record)
  }

  #setState(record: AttemptRecord, state: AttemptState<T>): void {
    if (this.#current === undefined && this.#others?.has(record) !== true) this.#current = record
    if (this.#current === record) {
      this.#currentState = state
      return
    }
    this.#others ??= new Map()
    this.#others.set(record, state)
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
    return this.#invoked
  }

  get hasInvokedWork(): boolean {
    return this.#settled !== 0 || this.#invoked !== 0
  }

  /** Whether invoked work, finished or not, may have had the operation's intended effect. */
  get mayHaveHadEffect(): boolean {
    return this.#uncertain || this.#invoked !== 0
  }

  /**
   * Resolves to the first success among abandoned attempts or, once all have
   * finished, the last of their results. Undefined if there are none. The scope
   * must be live, and its interruption leaves the promise pending.
   */
  lateResult(scope: CancellationScope): Promise<ClassifiedOutcome<T> | undefined> {
    const { promise, resolve } = Promise.withResolvers<SettledAttempt<T> | undefined>()
    const pending = new Set<AttemptRecord>()
    let result = this.#unreceived
    for (const [record, state] of this.#inProgress()) {
      if (!record.isAbandoned) continue
      // An observer can start a wait before the interrupted call abandons its result.
      if (typeof state === 'object') result = preferred(result, state)
      else pending.add(record)
    }
    const wait: LateWait<T> = { pending, result, resolve }
    if (!this.#resolveIfDone(wait)) {
      const waits = (this.#waits ??= new Set())
      waits.add(wait)
      // Work that never finishes must not accumulate the waits that gave up on it.
      whenCancelled(scope, () => void waits.delete(wait))
    }
    return promise.then((attempt) => attempt?.outcome)
  }

  *#inProgress(): Iterable<readonly [AttemptRecord, AttemptState<T>]> {
    if (this.#current) yield [this.#current, this.#currentState]
    if (this.#others) yield* this.#others
  }

  #finish(record: AttemptRecord, attempt?: SettledAttempt<T>): void {
    if (this.#waits === undefined) return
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
