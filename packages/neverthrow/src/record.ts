import { ResultError } from './result-error.js'
import type {
  LifecycleEvent,
  LifecycleObserver,
  Outcome,
  OutcomeClassifier,
  RepetitionDenialReason,
  RetryEvent,
} from '@resiliencejs/core'
import type { Err } from 'neverthrow'

/** Why a retry returned an `err` that it would otherwise have tried again. */
export type Decision =
  | { readonly kind: 'exhausted' }
  | { readonly kind: 'unsafe'; readonly reason: RepetitionDenialReason }

export interface ReceivedErr {
  /** The object that the work returned. */
  readonly result: Err<unknown, unknown>
  readonly isRetryable: boolean
  /** Set by each retry that stops on this `err`, so the outermost one has the last word. */
  decision?: Decision
}

/** One policy invocation that is still running. */
interface Invocation {
  readonly parent: symbol | undefined
  /** How the latest attempt below this policy ended, if the work itself ended it. */
  latest: ReceivedErr | 'thrown' | undefined
  hasExhausted: boolean
}

type RecordedEvent =
  | Extract<
      LifecycleEvent,
      { readonly type: 'policy.entered' | 'policy.exited' | 'attempt.started' | 'attempt.settled' }
    >
  | Exclude<RetryEvent, { readonly type: 'policy.custom.retry.scheduled' }>

/**
 * What the pipeline received from the work of one operation and what its retries decided.
 *
 * A retry reports its decision only as an event, without the outcome that it concerns. The
 * record finds that outcome by following each attempt up to the policies that called it, so
 * retries that overlap in a custom policy stay apart. It keeps entries only for policies and
 * attempts that are still running.
 */
export class OperationRecord implements LifecycleObserver<RecordedEvent> {
  readonly types = [
    'policy.entered',
    'policy.exited',
    'attempt.started',
    'attempt.settled',
    'policy.custom.retry.exhausted',
    'policy.custom.retry.suppressed',
  ] as const

  /** The last `err` that arrived while the pipeline was waiting for it. */
  lastErr: ReceivedErr | undefined
  readonly #errs = new WeakMap<object, ReceivedErr>()
  /** Errors that retries supplied in place of an outcome when they ran out. */
  readonly #replacements = new WeakSet<object>()
  readonly #invocations = new Map<symbol, Invocation>()
  readonly #callers = new Map<symbol, symbol | undefined>()

  onEvent(event: RecordedEvent): void {
    switch (event.type) {
      case 'policy.entered':
        this.#invocations.set(event.policyId, {
          parent: event.parentPolicyId,
          latest: undefined,
          hasExhausted: false,
        })
        break
      case 'policy.exited':
        this.#invocations.delete(event.policyId)
        break
      case 'attempt.started':
        this.#callers.set(event.attemptId, event.parentPolicyId)
        // If this attempt times out, what an earlier one threw no longer matters.
        for (const invocation of this.#callersOf(event.attemptId))
          if (invocation.latest === 'thrown') invocation.latest = undefined
        break
      case 'attempt.settled':
        this.#callers.delete(event.attemptId)
        break
      case 'policy.custom.retry.exhausted':
        this.#decide(event.policyId, { kind: 'exhausted' })
        break
      case 'policy.custom.retry.suppressed':
        this.#decide(event.policyId, { kind: 'unsafe', reason: event.payload.reason })
        break
    }
  }

  /** Classifies each `err` as the caller did. Also recognizes errors that retries supply. */
  readonly classify: OutcomeClassifier = (outcome) => {
    if (outcome.kind !== 'failure') return undefined
    const { error, policy } = outcome
    if (policy && this.#invocations.get(policy.id)?.hasExhausted === true && isObject(error))
      this.#replacements.add(error)
    const received = this.errOf(error)
    return received && { retryability: received.isRetryable ? 'retryable' : 'non-retryable' }
  }

  /** Records an `err` and returns the error that stands for it in the pipeline. */
  received(attemptId: symbol, err: ReceivedErr): ResultError {
    const error = new ResultError(err.result.error)
    this.#errs.set(error, err)
    this.lastErr = err
    this.#ended(attemptId, err)
    return error
  }

  threw(attemptId: symbol): void {
    this.#ended(attemptId, 'thrown')
  }

  /** The `err` that an error stands for in this operation. */
  errOf(error: unknown): ReceivedErr | undefined {
    return isObject(error) ? this.#errs.get(error) : undefined
  }

  /** Whether a retry supplied this failure because it ran out of calls. */
  isReplacement(outcome: Outcome<unknown>): boolean {
    return (
      outcome.kind === 'failure' &&
      outcome.failureSource === 'policy' &&
      isObject(outcome.error) &&
      this.#replacements.has(outcome.error)
    )
  }

  #ended(attemptId: symbol, latest: ReceivedErr | 'thrown'): void {
    for (const invocation of this.#callersOf(attemptId)) invocation.latest = latest
  }

  #decide(policyId: symbol, decision: Decision): void {
    const invocation = this.#invocations.get(policyId)
    if (!invocation) return
    const { latest } = invocation
    // An error supplied after an exception belongs to the exception, which must reject.
    invocation.hasExhausted = decision.kind === 'exhausted' && latest !== 'thrown'
    if (typeof latest === 'object') latest.decision = decision
  }

  /** The policies around an attempt, innermost first. */
  *#callersOf(attemptId: symbol): Generator<Invocation, void, undefined> {
    let policyId = this.#callers.get(attemptId)
    while (policyId !== undefined) {
      const invocation = this.#invocations.get(policyId)
      if (!invocation) return
      yield invocation
      policyId = invocation.parent
    }
  }
}

function isObject(value: unknown): value is object {
  return typeof value === 'object' && value !== null
}
