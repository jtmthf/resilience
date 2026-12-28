import { DeadlineExceededError } from '@resiliencejs/cancellation'
import { RepetitionTimeoutError } from './errors.js'
import type { Extent } from './extent.js'
import type { Interrupted, Outcome } from './outcome.js'

/** A policy, of which only the identity of its `wrap` matters here. */
interface Wrapping {
  readonly wrap: object
}

/**
 * The `wrap` of each policy that reports. Copies of a policy keep it, while a policy that
 * replaces or rebinds it is a different one and has to ask for itself.
 */
const reporting = new WeakSet<object>()

/** Makes a timeout that ends this policy report the last outcome that the policy received. */
export function reportLastOutcome<P extends Wrapping>(policy: P): P {
  reporting.add(policy.wrap)
  return policy
}

export function reportsLastOutcome(policy: Wrapping): boolean {
  return reporting.has(policy.wrap)
}

/** The deadline's own error, which aborted the signal, behind each error that replaced it. */
const reasons = new WeakMap<RepetitionTimeoutError, DeadlineExceededError>()

/**
 * The reason for the interruption that an error describes, or the error itself. A policy that
 * runs a child operation can pass on an error that names the child's last outcome.
 */
export function interruptionReason(error: unknown): unknown {
  return RepetitionTimeoutError.is(error) ? (reasons.get(error) ?? error) : error
}

/** The last outcomes of the retries and polls that are running in one operation. */
export class LastOutcomes {
  /** The latest to receive an outcome comes last. */
  readonly #running = new Map<Extent, Outcome<unknown> | undefined>()
  /** The error that replaces each deadline's own, which other operations can share. */
  readonly #errors = new WeakMap<DeadlineExceededError, RepetitionTimeoutError>()

  entered(invocation: Extent): void {
    this.#running.set(invocation, undefined)
  }

  received(invocation: Extent, outcome: Outcome<unknown>): void {
    // An interruption is not an outcome of the call that it ended.
    if (!this.#running.has(invocation) || invocation.interrupted) return
    this.#running.delete(invocation)
    this.#running.set(invocation, outcome)
  }

  exited(invocation: Extent): void {
    // The limits that ended it have yet to report, so choose their errors while it is known.
    if (this.#running.has(invocation))
      for (const reason of reasonsToEnd(invocation)) this.#errorFor(reason)
    this.#running.delete(invocation)
  }

  /** Adds the last outcome to a timeout if it ended a retry or poll that has one. */
  addTo(interrupted: Interrupted): Interrupted {
    const { kind, error: reason } = interrupted
    if (kind !== 'timeout' || !DeadlineExceededError.is(reason)) return interrupted
    const error = this.#errorFor(reason)
    return error ? { ...interrupted, error } : interrupted
  }

  /**
   * Like `addTo`, for a limit on one call of a policy. If that policy can continue, whatever
   * still runs within the call is abandoned and no later timeout reports it.
   */
  endCall(interrupted: Interrupted, caller: Extent): Interrupted {
    const result = this.addTo(interrupted)
    if (this.#running.size !== 0 && !caller.interrupted) {
      for (const invocation of this.#running.keys())
        if (reasonsToEnd(invocation).includes(interrupted.error)) this.#running.delete(invocation)
    }
    return result
  }

  #errorFor(reason: unknown): RepetitionTimeoutError | undefined {
    if (!DeadlineExceededError.is(reason)) return undefined
    const existing = this.#errors.get(reason)
    if (existing) return existing
    const lastOutcome = this.#outermostEndedBy(reason)
    if (lastOutcome === undefined) return undefined
    const error = new RepetitionTimeoutError({ lastOutcome: Object.freeze(lastOutcome) })
    this.#errors.set(reason, error)
    reasons.set(error, reason)
    return error
  }

  /** The outcome of the least nested retry or poll that has one, or the latest of several. */
  #outermostEndedBy(reason: unknown): Outcome<unknown> | undefined {
    let outermost: Outcome<unknown> | undefined
    let lowest = Infinity
    for (const [invocation, outcome] of this.#running) {
      if (outcome === undefined || !reasonsToEnd(invocation).includes(reason)) continue
      const depth = invocation.path.filter((extent) => this.#running.has(extent)).length
      if (depth > lowest) continue
      outermost = outcome
      lowest = depth
    }
    return outermost
  }
}

/**
 * The reasons of the timeouts that ended an invocation, or none if a cancellation did. Limits
 * around one another have separate reasons if they were overdue together.
 */
function reasonsToEnd(invocation: Extent): readonly unknown[] {
  const { interrupted } = invocation
  if (interrupted === undefined) return []
  const timeouts = invocation.path
    .map((extent) => extent.interrupted)
    .filter((ended) => ended?.kind === 'timeout')
    .map((ended) => ended?.error)
  return timeouts.includes(interrupted.error) ? timeouts : []
}
