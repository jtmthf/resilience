import type { CompletionCertainty } from './classification.js'
import {
  allowsOverlap,
  nonIdempotent,
  resolveSemantics,
  type OperationSemantics,
} from './semantics.js'

interface KeyedEvidence {
  /**
   * The idempotency key the attempt used. Omitting it asserts that the attempt
   * used the declared key, so supply it for attempts recorded elsewhere.
   */
  readonly key?: string | undefined
}

/**
 * What is known about an earlier physical attempt. An attempt stays outstanding
 * until its work finishes, even if its caller timed out.
 */
export type AttemptEvidence =
  | (KeyedEvidence & { readonly status: 'outstanding' })
  | (KeyedEvidence & {
      readonly status: 'settled'
      readonly completionCertainty: CompletionCertainty
    })

/**
 * Why another attempt would be unsafe:
 * - `key-mismatch`: an attempt with a different key may have had an effect.
 * - `prior-completion`: the intended effect already occurred.
 * - `unknown-completion`: a settled attempt may have had an effect.
 * - `unsafe-overlap`: an attempt is still outstanding and cannot be overlapped.
 */
export type RepetitionDenialReason =
  | 'key-mismatch'
  | 'prior-completion'
  | 'unknown-completion'
  | 'unsafe-overlap'

export type RepetitionEligibility =
  | { readonly eligible: true }
  | { readonly eligible: false; readonly reason: RepetitionDenialReason }

export interface CheckRepetitionOptions {
  /** Undeclared operations receive the safeguards of non-idempotent ones. */
  readonly semantics?: OperationSemantics | undefined
  /**
   * Every earlier attempt. A later attempt never resolves the uncertainty of an
   * earlier one, so replace an entry once better evidence about it arrives.
   */
  readonly attempts: readonly AttemptEvidence[]
}

/**
 * Decides immediately whether another attempt is safe, not whether it would
 * help. When several reasons apply, overlap comes last, because only
 * it can be resolved by waiting for outstanding attempts.
 */
export function checkRepetition(options: CheckRepetitionOptions): RepetitionEligibility {
  const { semantics: declared = nonIdempotent() } = options
  const semantics = resolveSemantics(declared)
  const { attempts } = options
  if (
    semantics.kind === 'keyed-idempotent' &&
    attempts.some(
      (attempt) =>
        attempt.key !== undefined && attempt.key !== semantics.key && !hadNoEffect(attempt),
    )
  ) {
    return denied('key-mismatch')
  }
  const settled = attempts.filter((attempt) => attempt.status === 'settled')
  const reason = denialReason(semantics, {
    completed: settled.some((attempt) => attempt.completionCertainty === 'completed'),
    uncertain: !settled.every(hadNoEffect),
    // Anything not known to have settled counts as outstanding.
    outstanding: settled.length !== attempts.length,
  })
  return reason === undefined ? ELIGIBLE : denied(reason)
}

export const ELIGIBLE: { readonly eligible: true } = Object.freeze({ eligible: true })

/** What a set of attempts that all used the declared key establishes together. */
export interface EvidenceSummary {
  /** Whether a settled attempt had the intended effect. */
  readonly completed: boolean
  /** Whether a settled attempt had or may have had it. */
  readonly uncertain: boolean
  readonly outstanding: boolean
}

/** What is known after attempts that failed without saying whether they had an effect. */
export function evidenceOfFailures(count: number): EvidenceSummary {
  return { completed: false, uncertain: count !== 0, outstanding: false }
}

export function denialReason(
  semantics: OperationSemantics,
  { completed, uncertain, outstanding }: EvidenceSummary,
): RepetitionDenialReason | undefined {
  if (semantics.kind === 'non-idempotent') {
    if (completed) return 'prior-completion'
    if (uncertain) return 'unknown-completion'
  }
  return outstanding && !allowsOverlap(semantics) ? 'unsafe-overlap' : undefined
}

function denied(reason: RepetitionDenialReason): RepetitionEligibility {
  return Object.freeze({ eligible: false, reason })
}

/** Whether the evidence rules out an effect, which an outstanding attempt never does. */
function hadNoEffect(attempt: AttemptEvidence): boolean {
  return attempt.status === 'settled' && attempt.completionCertainty === 'not-completed'
}
