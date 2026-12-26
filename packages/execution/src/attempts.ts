import type { Classification, ClassifiedOutcome, CompletionCertainty } from './classification.js'
import { UnsafeRepetitionError } from './errors.js'
import type { AttemptOutcome } from './outcome.js'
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
  #isReceived = false
  #isInvoked = false
  readonly #isAwaited: () => boolean

  /** `isAwaited` reports whether the call that made the reservation is still waiting. */
  constructor(isAwaited: () => boolean) {
    this.#isAwaited = isAwaited
  }

  /** Whether no call received the actual result or is still waiting to. */
  get isAbandoned(): boolean {
    return !this.#isReceived && (this.#outcome !== undefined || !this.#isAwaited())
  }

  /** Whether a call or wait that is still current delivered the actual result. */
  get isReceived(): boolean {
    return this.#isReceived
  }

  /** Whether the work began, after which it may have had an effect. */
  get isInvoked(): boolean {
    return this.#isInvoked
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

  /** Call immediately before the work runs. The attempt is then outstanding until it settles. */
  invoke(): void {
    this.#isInvoked = true
  }

  receive(): void {
    this.#isReceived = true
  }

  disown(): void {
    this.#isReceived = false
  }

  settle(outcome: AttemptOutcome<T>, classification: Classification): void {
    this.#outcome = { ...outcome, classification }
    this.#finish()
  }

  withdraw(): void {
    this.#finish()
  }
}

/**
 * The results that one call delivered, which it gives up if it is interrupted.
 * Results also count as delivered by every call that encloses it.
 */
export class AttemptDelivery<T> {
  readonly #enclosing: AttemptDelivery<T> | undefined
  readonly #records = new Set<AttemptRecord<T>>()

  constructor(enclosing?: AttemptDelivery<T>) {
    this.#enclosing = enclosing
  }

  receive(record: AttemptRecord<T>): void {
    record.receive()
    this.#records.add(record)
    this.#enclosing?.receive(record)
  }

  /** The caller never saw these results, so a later wait can still report them. */
  revoke(): void {
    for (const record of this.#records) record.disown()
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
  ): void {
    // Settled records follow the order in which they finished.
    this.#records.delete(record)
    this.#records.add(record)
    record.settle(result.outcome, result.classification)
  }

  /** Number of invoked attempts that have yet to settle. */
  get outstandingWork(): number {
    let count = 0
    for (const { isInvoked, outcome } of this.#records) {
      if (isInvoked && outcome === undefined) count++
    }
    return count
  }

  get hasInvokedWork(): boolean {
    return Array.from(this.#records).some(({ isInvoked }) => isInvoked)
  }

  /** Whether invoked work, finished or not, may have had the operation's intended effect. */
  get mayHaveHadEffect(): boolean {
    return Array.from(this.#records).some(
      ({ isInvoked, outcome }) =>
        isInvoked && outcome?.classification.completionCertainty !== 'not-completed',
    )
  }

  /** Withdraws a reservation unless its work was invoked. */
  release(record: AttemptRecord<T>): void {
    if (record.isInvoked) return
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
          last = record.outcome ?? last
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
        for (const record of this.#records) {
          if (record.outcome !== undefined && !record.isReceived) delivery.receive(record)
        }
      },
    }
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
