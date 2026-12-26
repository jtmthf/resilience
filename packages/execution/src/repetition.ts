import type { CompletionCertainty } from './classification.js'

/**
 * What a developer guarantees about repeating a logical operation.
 * `concurrencySafe` states whether attempts may also overlap. Only read-only
 * operations assume it.
 */
export type OperationSemantics =
  | { readonly kind: 'read-only'; readonly concurrencySafe?: boolean | undefined }
  | { readonly kind: 'idempotent'; readonly concurrencySafe?: boolean | undefined }
  | {
      readonly kind: 'keyed-idempotent'
      /**
       * Nonempty and owned by the application, which persists it, sends it with
       * every attempt and relies on the dependency to honor it.
       */
      readonly key: string
      readonly concurrencySafe?: boolean | undefined
    }
  | { readonly kind: 'non-idempotent' }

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
  const semantics = resolveSemantics(options.semantics)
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
  if (semantics.kind === 'non-idempotent') {
    const settled = attempts.filter((attempt) => attempt.status === 'settled')
    if (settled.some((attempt) => attempt.completionCertainty === 'completed')) {
      return denied('prior-completion')
    }
    if (!settled.every(hadNoEffect)) return denied('unknown-completion')
  }
  // Anything not known to have settled counts as outstanding.
  if (!allowsOverlap(semantics) && attempts.some(({ status }) => status !== 'settled')) {
    return denied('unsafe-overlap')
  }
  return Object.freeze({ eligible: true })
}

function denied(reason: RepetitionDenialReason): RepetitionEligibility {
  return Object.freeze({ eligible: false, reason })
}

/** Whether the evidence rules out an effect, which an outstanding attempt never does. */
export function hadNoEffect(attempt: AttemptEvidence): boolean {
  return attempt.status === 'settled' && attempt.completionCertainty === 'not-completed'
}

function allowsOverlap(semantics: OperationSemantics): boolean {
  switch (semantics.kind) {
    case 'read-only':
      return semantics.concurrencySafe ?? true
    case 'idempotent':
    case 'keyed-idempotent':
      return semantics.concurrencySafe ?? false
    case 'non-idempotent':
      return false
  }
}

/** Copies a valid declaration so that later mutation cannot weaken its safeguards. */
export function resolveSemantics(declared: OperationSemantics | undefined): OperationSemantics {
  if (declared === undefined) return Object.freeze({ kind: 'non-idempotent' })
  const semantics: Readonly<Record<string, unknown>> = { ...declared }
  const { kind, key, concurrencySafe } = semantics
  if (concurrencySafe !== undefined && typeof concurrencySafe !== 'boolean') {
    throw new TypeError('Expected concurrencySafe to be a boolean')
  }
  if (kind === 'keyed-idempotent') {
    if (typeof key !== 'string' || key === '') {
      throw new TypeError('Keyed-idempotent semantics require a nonempty string key')
    }
    return Object.freeze({ kind, key, concurrencySafe })
  }
  if (key !== undefined) {
    throw new TypeError('Only keyed-idempotent semantics accept an idempotency key')
  }
  if (kind === 'read-only' || kind === 'idempotent') {
    return Object.freeze({ kind, concurrencySafe })
  }
  if (kind !== 'non-idempotent') throw new TypeError('Expected known operation semantics')
  if (concurrencySafe === true) {
    throw new TypeError('Non-idempotent semantics cannot be concurrency safe')
  }
  return Object.freeze({ kind })
}
