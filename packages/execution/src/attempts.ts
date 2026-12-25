import type { Classification, ClassifiedOutcome } from './classification.js'
import { UnsafeRepetitionError } from './errors.js'
import type { AttemptOutcome, Outcome } from './outcome.js'
import {
  checkRepetition,
  hadNoEffect,
  type AttemptEvidence,
  type OperationSemantics,
  type RepetitionDenialReason,
  type RepetitionEligibility,
} from './repetition.js'

const OUTSTANDING: AttemptEvidence = Object.freeze({ status: 'outstanding' })

/** One reservation to invoke the work, which stays outstanding until it settles. */
export class AttemptRecord<T> {
  #outcome: ClassifiedOutcome<T> | undefined
  #finish!: () => void
  /** Resolves once the attempt settles or its reservation is withdrawn. */
  readonly finished: Promise<void> = new Promise((resolve) => {
    this.#finish = resolve
  })
  /** Whether a policy or the caller received the actual result. */
  received = false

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
  reserve(): AttemptRecord<T> | UnsafeRepetitionError {
    const eligibility = this.check()
    if (!eligibility.eligible) {
      const { reason } = eligibility
      return new UnsafeRepetitionError(reason, { priorOutcome: this.#outcomeBehind(reason) })
    }
    const record = new AttemptRecord<T>()
    this.#records.add(record)
    return record
  }

  /** Withdraws a reservation whose work was never invoked. */
  release(record: AttemptRecord<T>): void {
    this.#records.delete(record)
    record.withdraw()
  }

  /**
   * Resolves to the first success among results that nobody received or, once
   * all have finished, the last of them. Undefined if there are none.
   */
  async lateOutcome(): Promise<ClassifiedOutcome<T> | undefined> {
    const awaited = Array.from(this.#records).filter((record) => !record.received)
    if (awaited.length === 0) return undefined
    return new Promise((resolve) => {
      let remaining = awaited.length
      let last: ClassifiedOutcome<T> | undefined
      for (const record of awaited) {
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

  /** Records that a wait delivered `outcome`, which also supersedes earlier late results. */
  receive(outcome: Outcome<T>): void {
    const settled = Array.from(this.#records).filter((record) => record.outcome !== undefined)
    if (!settled.some((record) => record.outcome === outcome)) return
    for (const record of settled) record.received = true
  }

  /** The latest settled outcome that caused the denial. An unsettled attempt has none. */
  #outcomeBehind(reason: RepetitionDenialReason): ClassifiedOutcome<T> | undefined {
    if (reason === 'unsafe-overlap') return undefined
    return Array.from(this.#records)
      .reverse()
      .find(({ evidence }) =>
        reason === 'prior-completion'
          ? evidence.status === 'settled' && evidence.completionCertainty === 'completed'
          : evidence.status === 'settled' && !hadNoEffect(evidence),
      )?.outcome
  }
}
