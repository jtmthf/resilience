import type { Classification, ClassifiedOutcome, CompletionCertainty } from './classification.js'
import { UnsafeRepetitionError } from './errors.js'
import type { AttemptOutcome, Outcome } from './outcome.js'
import {
  checkRepetition,
  type AttemptEvidence,
  type OperationSemantics,
  type RepetitionDenialReason,
  type RepetitionEligibility,
} from './repetition.js'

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

/** One reservation to invoke the work, which stays outstanding until it settles. */
export class AttemptRecord<T> {
  #outcome: ClassifiedOutcome<T> | undefined
  #finish!: () => void
  /** Resolves once the attempt settles or its reservation is withdrawn. */
  readonly finished: Promise<void> = new Promise((resolve) => {
    this.#finish = resolve
  })
  /** Whether a call or wait that is still current delivered the actual result. */
  received = false
  /** Whether the work began, after which it may have had an effect. */
  invoked = false
  readonly #isAwaited: () => boolean

  /** `isAwaited` reports whether the call that made the reservation is still waiting. */
  constructor(isAwaited: () => boolean) {
    this.#isAwaited = isAwaited
  }

  /** Whether no call received the actual result or is still waiting to. */
  get isAbandoned(): boolean {
    return !this.received && (this.#outcome !== undefined || !this.#isAwaited())
  }

  /** The actual result of the work, even if its caller stopped waiting. */
  get outcome(): ClassifiedOutcome<T> | undefined {
    return this.#outcome
  }

  get evidence(): AttemptEvidence {
    if (this.#outcome === undefined) return OUTSTANDING
    const { completionCertainty } = this.#outcome.classification
    return { status: 'settled', completionCertainty }
  }

  settle(outcome: AttemptOutcome<T>, classification: Classification): void {
    this.#outcome = { ...outcome, classification }
    this.#finish()
  }

  withdraw(): void {
    this.#finish()
  }
}

/** Every attempt of one logical operation, and the only authority to start another. */
export class AttemptHistory<T> {
  readonly #semantics: OperationSemantics
  readonly #records = new Set<AttemptRecord<T>>()

  constructor(semantics: OperationSemantics) {
    this.#semantics = semantics
  }

  check(): RepetitionEligibility {
    return checkRepetition({
      semantics: this.#semantics,
      attempts: Array.from(this.#records, (record) => record.evidence),
    })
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
  ): void {
    // Settled records follow the order in which they finished.
    this.#records.delete(record)
    this.#records.add(record)
    record.settle(result.outcome, result.classification)
  }

  /** Whether invoked work, finished or not, may have had the operation's intended effect. */
  get mayHaveHadEffect(): boolean {
    return Array.from(this.#records).some(
      ({ invoked, outcome }) =>
        invoked && outcome?.classification.completionCertainty !== 'not-completed',
    )
  }

  /** Withdraws a reservation whose work was never invoked. */
  release(record: AttemptRecord<T>): void {
    this.#records.delete(record)
    record.withdraw()
  }

  /**
   * Resolves to the first success among abandoned attempts or, once all have
   * finished, the last of their results. Undefined if there are none.
   */
  async abandonedOutcome(): Promise<ClassifiedOutcome<T> | undefined> {
    const abandoned = Array.from(this.#records).filter((record) => record.isAbandoned)
    if (abandoned.length === 0) return undefined
    return new Promise((resolve) => {
      let remaining = abandoned.length
      let last: ClassifiedOutcome<T> | undefined
      for (const record of abandoned) {
        void record.finished.then(() => {
          remaining--
          last = record.outcome ?? last
          const succeeded =
            last?.kind === 'success' && last.classification.failureCategory === undefined
          if (succeeded || remaining === 0) resolve(last)
        })
      }
    })
  }

  /**
   * The records that a wait accounts for by delivering `outcome`: its own and
   * any other unreceived result it supersedes. None if the wait was interrupted.
   */
  coveredBy(outcome: Outcome<T>): readonly AttemptRecord<T>[] {
    const settled = Array.from(this.#records).filter((record) => record.outcome !== undefined)
    if (!settled.some((record) => record.outcome === outcome)) return []
    return settled.filter((record) => !record.received)
  }

  /** The latest settled outcome that caused the denial. An unsettled attempt has none. */
  #outcomeBehind(reason: RepetitionDenialReason): ClassifiedOutcome<T> | undefined {
    const certainty = BLOCKING_CERTAINTY[reason]
    if (certainty === undefined) return undefined
    return Array.from(this.#records)
      .reverse()
      .find(({ outcome }) => outcome?.classification.completionCertainty === certainty)?.outcome
  }
}
