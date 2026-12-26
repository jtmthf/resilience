import type { Classification, ClassifiedOutcome, CompletionCertainty } from './classification.js'
import { UnsafeRepetitionError } from './errors.js'
import type { AttemptOutcome } from './outcome.js'
import {
  checkRepetition,
  hadNoEffect,
  type AttemptEvidence,
  type RepetitionDenialReason,
  type RepetitionEligibility,
} from './repetition.js'
import type { OperationSemantics } from './semantics.js'

const OUTSTANDING: AttemptEvidence = Object.freeze({ status: 'outstanding' })

/** The evidence behind each denial that a settled attempt can cause. */
const BLOCKING_CERTAINTY: Readonly<
  Record<RepetitionDenialReason, CompletionCertainty | undefined>
> = {
  'prior-completion': 'completed',
  'unknown-completion': 'unknown',
  'unsafe-overlap': undefined,
  // Attempts of one operation always share its key.
  'key-mismatch': undefined,
}

/** An attempt whose invoked work finished. */
export interface SettledAttempt<T> {
  readonly status: 'settled'
  /** The actual result of the work, even if its caller stopped waiting. */
  readonly outcome: ClassifiedOutcome<T>
  /** Whether a call or wait that is still current delivered the actual result. */
  isReceived: boolean
}

type AttemptState<T> =
  | { readonly status: 'reserved' }
  /** The work began, so it may have had an effect. */
  | { readonly status: 'invoked' }
  | SettledAttempt<T>
  /** The work never ran, even if the attempt was announced. */
  | { readonly status: 'withdrawn' }

/** One reservation to invoke the work, which stays outstanding until it settles or is withdrawn. */
export class AttemptRecord<T> {
  #state: AttemptState<T> = { status: 'reserved' }
  readonly #finished: PromiseWithResolvers<void> = Promise.withResolvers()
  readonly #isAwaited: () => boolean

  /** `isAwaited` reports whether the call that made the reservation is still waiting. */
  constructor(isAwaited: () => boolean) {
    this.#isAwaited = isAwaited
  }

  get state(): AttemptState<T> {
    return this.#state
  }

  /** Resolves once the attempt settles or its reservation is withdrawn. */
  get finished(): Promise<void> {
    return this.#finished.promise
  }

  /** Whether no call received the actual result or is still waiting to. */
  get isAbandoned(): boolean {
    return this.#state.status === 'settled' ? !this.#state.isReceived : !this.#isAwaited()
  }

  /** Whether the work began, after which it may have had an effect. */
  get wasInvoked(): boolean {
    return this.#state.status === 'invoked' || this.#state.status === 'settled'
  }

  get evidence(): AttemptEvidence {
    if (this.#state.status !== 'settled') return OUTSTANDING
    const { completionCertainty } = this.#state.outcome.classification
    return { status: 'settled', completionCertainty }
  }

  /** Call immediately before the work runs. The attempt is then outstanding until it settles. */
  invoke(): void {
    this.#state = { status: 'invoked' }
  }

  settle(outcome: ClassifiedOutcome<T>): SettledAttempt<T> {
    const settled: SettledAttempt<T> = { status: 'settled', outcome, isReceived: false }
    this.#state = settled
    this.#finished.resolve()
    return settled
  }

  withdraw(): void {
    this.#state = { status: 'withdrawn' }
    this.#finished.resolve()
  }
}

/**
 * The results that one call delivered, which it gives up if it is interrupted.
 * Results also count as delivered by every call that encloses it.
 */
export class AttemptDelivery<T> {
  readonly #enclosing: AttemptDelivery<T> | undefined
  readonly #attempts = new Set<SettledAttempt<T>>()

  constructor(enclosing?: AttemptDelivery<T>) {
    this.#enclosing = enclosing
  }

  receive(attempt: SettledAttempt<T>): void {
    attempt.isReceived = true
    this.#attempts.add(attempt)
    this.#enclosing?.receive(attempt)
  }

  /** The caller never saw these results, so a later wait can still report them. */
  revoke(): void {
    for (const attempt of this.#attempts) attempt.isReceived = false
  }
}

/** The actual result of attempts that their calls abandoned. */
export interface LateResult<T> {
  readonly outcome: ClassifiedOutcome<T>
  /** Delivers this result and every other unreceived one that it supersedes. */
  readonly deliverTo: (delivery: AttemptDelivery<T>) => void
}

/** Every attempt of one logical operation, and the only authority to start another. */
export class AttemptHistory<T> {
  readonly #semantics: OperationSemantics
  readonly #records = new Set<AttemptRecord<T>>()
  #announced = 0

  constructor(semantics: OperationSemantics) {
    this.#semantics = semantics
  }

  check(): RepetitionEligibility {
    return checkRepetition({
      semantics: this.#semantics,
      attempts: Array.from(this.#records, (record) => record.evidence),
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

  /** Checks and reserves in one synchronous step, so racing callers cannot both pass. */
  reserve(isAwaited: () => boolean): AttemptRecord<T> | UnsafeRepetitionError {
    const eligibility = this.check()
    if (!eligibility.eligible) {
      const { reason } = eligibility
      return new UnsafeRepetitionError(reason, { priorOutcome: this.#outcomeBehind(reason) })
    }
    const record = new AttemptRecord<T>(isAwaited)
    this.#records.add(record)
    return record
  }

  settle(
    record: AttemptRecord<T>,
    result: { readonly outcome: AttemptOutcome<T>; readonly classification: Classification },
  ): SettledAttempt<T> {
    // Settled records follow the order in which they finished.
    this.#records.delete(record)
    this.#records.add(record)
    return record.settle({ ...result.outcome, classification: result.classification })
  }

  /** Settled attempts in the order in which they finished. */
  get #settled(): SettledAttempt<T>[] {
    return Array.from(this.#records, ({ state }) => state).filter(
      (state) => state.status === 'settled',
    )
  }

  /** Number of invoked attempts that have yet to settle. */
  get outstandingWork(): number {
    let count = 0
    for (const { state } of this.#records) {
      if (state.status === 'invoked') count++
    }
    return count
  }

  get hasInvokedWork(): boolean {
    return Array.from(this.#records).some(({ wasInvoked }) => wasInvoked)
  }

  /** Whether invoked work, finished or not, may have had the operation's intended effect. */
  get mayHaveHadEffect(): boolean {
    return Array.from(this.#records).some(
      ({ wasInvoked, evidence }) => wasInvoked && !hadNoEffect(evidence),
    )
  }

  /** Withdraws a reservation unless its work was invoked. */
  release(record: AttemptRecord<T>): void {
    if (record.state.status !== 'reserved') return
    this.#records.delete(record)
    record.withdraw()
  }

  /**
   * Resolves to the first success among abandoned attempts or, once all have
   * finished, the last of their results. Undefined if there are none.
   */
  async lateResult(): Promise<LateResult<T> | undefined> {
    const abandoned = Array.from(this.#records).filter((record) => record.isAbandoned)
    if (abandoned.length === 0) return undefined
    return new Promise((resolve) => {
      let remaining = abandoned.length
      let last: ClassifiedOutcome<T> | undefined
      for (const record of abandoned) {
        void record.finished.then(() => {
          remaining--
          if (record.state.status === 'settled') last = record.state.outcome
          const succeeded =
            last?.kind === 'success' && last.classification.failureCategory === undefined
          if (succeeded || remaining === 0) resolve(last && this.#late(last))
        })
      }
    })
  }

  #late(outcome: ClassifiedOutcome<T>): LateResult<T> {
    return {
      outcome,
      deliverTo: (delivery): void => {
        for (const attempt of this.#settled) {
          if (!attempt.isReceived) delivery.receive(attempt)
        }
      },
    }
  }

  /** The latest settled outcome that caused the denial. An unsettled attempt has none. */
  #outcomeBehind(reason: RepetitionDenialReason): ClassifiedOutcome<T> | undefined {
    const certainty = BLOCKING_CERTAINTY[reason]
    if (certainty === undefined) return undefined
    return this.#settled
      .reverse()
      .find(({ outcome }) => outcome.classification.completionCertainty === certainty)?.outcome
  }
}
