import { DeadlineExceededError } from '@resiliencejs/cancellation'
import { RepetitionTimeoutError } from './errors.js'
import type { Extent } from './extent.js'
import type { Interrupted, Outcome } from './outcome.js'

/** What matters of a policy here, where nothing calls it. */
interface Wrapping {
  readonly wrap: object
}

/** Identified by `wrap`, which copies of a policy keep unless they behave differently. */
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
  /** Every policy is entered before those within it, so the outermost come first. */
  readonly #running = new Map<Extent, Outcome<unknown> | undefined>()
  /** The error that replaces each deadline's own, which other operations can share. */
  readonly #errors = new WeakMap<DeadlineExceededError, RepetitionTimeoutError>()

  entered(invocation: Extent): void {
    this.#running.set(invocation, undefined)
  }

  received(invocation: Extent, outcome: Outcome<unknown>): void {
    // An interruption is not an outcome of the call that it ended.
    if (this.#running.has(invocation) && !invocation.interrupted)
      this.#running.set(invocation, outcome)
  }

  exited(invocation: Extent, interrupted: Interrupted | undefined): void {
    // The policies around it have yet to pass the timeout on.
    if (interrupted) this.addTo(interrupted)
    this.#running.delete(invocation)
  }

  /** Adds the last outcome to a timeout if it ended a retry or poll that has one. */
  addTo(interrupted: Interrupted): Interrupted {
    const { kind, error: reason } = interrupted
    if (kind !== 'timeout' || !DeadlineExceededError.is(reason)) return interrupted
    const error = this.#errors.get(reason) ?? this.#describe(reason)
    return error ? { ...interrupted, error } : interrupted
  }

  #describe(reason: DeadlineExceededError): RepetitionTimeoutError | undefined {
    for (const [invocation, lastOutcome] of this.#running) {
      // Every scope that a deadline reaches shares its reason.
      if (lastOutcome === undefined || invocation.interrupted?.error !== reason) continue
      const error = new RepetitionTimeoutError({ lastOutcome: Object.freeze(lastOutcome) })
      this.#errors.set(reason, error)
      reasons.set(error, reason)
      return error
    }
    return undefined
  }
}
