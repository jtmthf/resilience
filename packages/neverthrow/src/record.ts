import type {
  LifecycleEvent,
  LifecycleObserver,
  Outcome,
  OutcomeClassifier,
  PollEvent,
  RepetitionDenialReason,
  RetryEvent,
} from '@resiliencejs/core'
import type { Err } from 'neverthrow'
import { ResultError } from './result-error.js'

/** Why a retry or poll that wanted another call stopped without one. */
export type Decision =
  | { readonly kind: 'exhausted' }
  | { readonly kind: 'unsafe'; readonly reason: RepetitionDenialReason }

interface PolicyInvocation {
  readonly parent: symbol | undefined
  /** Whether what it received most recently from below came from an exception. */
  hasThrown: boolean
  decision: Decision | undefined
}

export interface ReceivedErr {
  /** The object that the work returned. */
  readonly result: Err<unknown, unknown>
  readonly isRetryable: boolean
  /** The policies that were waiting for it, innermost first. */
  readonly callers: readonly PolicyInvocation[]
}

type RecordedEvent =
  | Extract<
      LifecycleEvent,
      { readonly type: 'policy.entered' | 'policy.exited' | 'attempt.started' | 'attempt.settled' }
    >
  | Exclude<RetryEvent, { readonly type: 'policy.custom.retry.scheduled' }>
  | Extract<PollEvent, { readonly type: 'policy.custom.poll.exhausted' }>

/**
 * What the pipeline received from the work of one operation and why its policies stopped.
 *
 * A retry or poll reports that it stopped only as an event, without the outcome it returns.
 * Each `err` therefore keeps the policy invocations around it, which shows afterwards whether
 * one of them stopped on it even if attempts overlapped. The record itself keeps entries only
 * for policies and attempts that are still running.
 */
export class OperationRecord implements LifecycleObserver<RecordedEvent> {
  readonly types = [
    'policy.entered',
    'policy.exited',
    'attempt.started',
    'attempt.settled',
    'policy.custom.poll.exhausted',
    'policy.custom.retry.exhausted',
    'policy.custom.retry.suppressed',
  ] as const

  /** The last `err` that arrived while the pipeline was waiting for it. */
  lastErr: ReceivedErr | undefined
  /** What `retryable` threw. */
  bug: { readonly error: unknown } | undefined
  readonly #errs = new WeakMap<object, ReceivedErr>()
  /** Errors that policies supplied because they ran out of calls. */
  readonly #exhaustions = new WeakSet<object>()
  readonly #invocations = new Map<symbol, PolicyInvocation>()
  readonly #attempts = new Map<symbol, { readonly parent: symbol | undefined }>()

  onEvent(event: RecordedEvent): void {
    switch (event.type) {
      case 'policy.entered':
        this.#invocations.set(event.policyId, {
          parent: event.parentPolicyId,
          hasThrown: false,
          decision: undefined,
        })
        break
      case 'policy.exited':
        this.#invocations.delete(event.policyId)
        break
      case 'attempt.started': {
        const attempt = { parent: event.parentPolicyId }
        this.#attempts.set(event.attemptId, attempt)
        for (const caller of this.#callersOf(attempt)) caller.hasThrown = false
        break
      }
      case 'attempt.settled':
        this.#attempts.delete(event.attemptId)
        break
      case 'policy.custom.poll.exhausted':
      case 'policy.custom.retry.exhausted':
        this.#decide(event.policyId, { kind: 'exhausted' })
        break
      case 'policy.custom.retry.suppressed':
        this.#decide(event.policyId, { kind: 'unsafe', reason: event.payload.reason })
        break
    }
  }

  /** Classifies each `err` as the caller did, and notes where other failures came from. */
  readonly classify: OutcomeClassifier = (outcome) => {
    if (outcome.kind !== 'failure') return undefined
    this.#noteSource(outcome)
    const received = this.errOf(outcome.error)
    return received && { retryability: received.isRetryable ? 'retryable' : 'non-retryable' }
  }

  /** Records an `err` and returns the error that stands for it in the pipeline. */
  received(
    attemptId: symbol,
    err: Pick<ReceivedErr, 'result' | 'isRetryable'> & { readonly isAbandoned: boolean },
  ): ResultError {
    const { result, isRetryable, isAbandoned } = err
    const received = {
      result,
      isRetryable,
      callers: this.#callersOf(this.#attempts.get(attemptId)),
    }
    const error = new ResultError(result.error)
    // A custom policy can still wait for an abandoned attempt and return what it gets.
    this.#errs.set(error, received)
    if (!isAbandoned) this.lastErr = received
    return error
  }

  threw(attemptId: symbol): void {
    for (const caller of this.#callersOf(this.#attempts.get(attemptId))) caller.hasThrown = true
  }

  /** The `err` that an error stands for in this operation. */
  errOf(error: unknown): ReceivedErr | undefined {
    return isObject(error) ? this.#errs.get(error) : undefined
  }

  /** Whether a retry or poll supplied this failure because it ran out of calls. */
  isExhaustion(outcome: Outcome<unknown>): boolean {
    return (
      outcome.kind === 'failure' &&
      outcome.failureSource === 'policy' &&
      isObject(outcome.error) &&
      this.#exhaustions.has(outcome.error)
    )
  }

  // The kernel classifies what a policy supplies before it reports that the policy exited.
  #noteSource({ error, failureSource, policy }: Outcome<unknown> & { kind: 'failure' }): void {
    const invocation = policy && this.#invocations.get(policy.id)
    if (!invocation) return
    if (failureSource === 'policy-exception') {
      for (const caller of this.#callersOf(invocation)) caller.hasThrown = true
      return
    }
    // An error that replaces an exception must reject as the exception would have.
    const { decision, hasThrown } = invocation
    if (decision?.kind === 'exhausted' && !hasThrown && isObject(error))
      this.#exhaustions.add(error)
  }

  #decide(policyId: symbol, decision: Decision): void {
    const invocation = this.#invocations.get(policyId)
    if (invocation) invocation.decision = decision
  }

  /** The running policies that wait for an attempt or another policy, innermost first. */
  #callersOf(
    start: { readonly parent: symbol | undefined } | undefined,
  ): readonly PolicyInvocation[] {
    const callers: PolicyInvocation[] = []
    let next = start
    while (next?.parent !== undefined) {
      const caller = this.#invocations.get(next.parent)
      if (caller) callers.push(caller)
      next = caller
    }
    return callers
  }
}

function isObject(value: unknown): value is object {
  return typeof value === 'object' && value !== null
}
