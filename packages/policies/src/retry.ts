import {
  checkRepetition,
  definePolicy,
  type ClassifiedOutcome,
  type Continuation,
  type ExecutionContext,
  type RepetitionDenialReason,
  type PolicyEvent,
} from '@resilience/execution'
import { exponential, fullJitter, type Schedule } from '@resilience/schedule'
import type { Duration } from '@resilience/time'
import { inspectCallback, isInterrupted } from './callback.js'
import { executable, type ExplicitExecutablePolicy } from './executable.js'

/** Counts completed continuation calls within this invocation, including the initial call. */
interface RetryProgress {
  readonly attempts: number
}

export type RetryEvent =
  | PolicyEvent<'policy.custom.retry.scheduled', RetryProgress & { readonly delay: Duration }>
  | PolicyEvent<
      'policy.custom.retry.suppressed',
      RetryProgress & { readonly reason: RepetitionDenialReason }
    >
  | PolicyEvent<'policy.custom.retry.exhausted', RetryProgress>

const backoff = exponential('100ms').jittered(fullJitter())

export interface RetryOptions {
  /** Replaces the default decision, including for fulfilled responses. Safety still applies. */
  readonly when?:
    | ((
        outcome: ClassifiedOutcome<unknown>,
        context: ExecutionContext,
      ) => boolean | PromiseLike<boolean>)
    | undefined
  readonly instance?: string | undefined
  /** Positive safe integer including the first call. Defaults to three. */
  readonly maxAttempts?: number | undefined
  /**
   * What to do when a retry could unsafely overlap an attempt that outlived its
   * call. By default, `suppress` keeps the original outcome. `wait` waits for the
   * attempt and applies `when` to its actual result, so a late success can be
   * returned without running the work again. Only cancellation or an enclosing
   * deadline ends the wait early. Semantics that allow overlap never wait.
   */
  readonly onOutstanding?: 'suppress' | 'wait' | undefined
  /** Replaces exponential backoff with full jitter starting at 100 ms. */
  readonly schedule?: Schedule<ClassifiedOutcome<unknown>> | undefined
}

/** Retries transient outcomes when the operation can safely run again. */
export function retry(options: RetryOptions = {}): ExplicitExecutablePolicy {
  if (typeof options !== 'object' || Array.isArray(options))
    throw new TypeError('Expected retry options')
  const {
    instance,
    when = isRetryable,
    maxAttempts = 3,
    schedule = backoff,
    onOutstanding = 'suppress',
  } = options
  if (typeof when !== 'function') throw new TypeError('Expected when to be a function')
  if (!Number.isSafeInteger(maxAttempts) || maxAttempts < 1)
    throw new RangeError('Expected maxAttempts to be a positive safe integer')
  if (typeof schedule.driver !== 'function') throw new TypeError('Expected a schedule')
  if (!['suppress', 'wait'].includes(onOutstanding))
    throw new TypeError("Expected onOutstanding to be 'suppress' or 'wait'")
  return executable(
    definePolicy({
      name: 'retry',
      instance,
      requiresSemantics: true,
      async wrap(context, next) {
        const driver = schedule.driver(context.runtime)
        const waits = onOutstanding === 'wait' && !canOverlap(context)
        let attempts = 1
        let outcome = await next()
        while (!isInterrupted(context)) {
          const result = inspectCallback(when(outcome, context), context)
          const selected = result.kind === 'ready' ? result.value : await result.promise
          if (!selected) break
          const late = waits ? await receiveLate(outcome, next) : undefined
          if (isInterrupted(context)) break
          if (late) {
            outcome = late
            continue
          }
          const eligibility = next.checkRepetition()
          if (!eligibility.eligible) {
            context.emitEvent('policy.custom.retry.suppressed', () =>
              Object.freeze({ attempts, reason: eligibility.reason }),
            )
            break
          }
          const decision = attempts < maxAttempts ? driver.next(outcome) : undefined
          if (isInterrupted(context)) break
          if (decision === undefined || decision.type === 'stop') {
            context.emitEvent('policy.custom.retry.exhausted', () => Object.freeze({ attempts }))
            break
          }
          context.emitEvent('policy.custom.retry.scheduled', () =>
            Object.freeze({ attempts, delay: decision.delay }),
          )
          if (isInterrupted(context)) break
          if (decision.delay.nanoseconds > 0n)
            await context.runtime.time.sleep(decision.delay, context.signal)
          outcome = await next({ attemptType: 'retry' })
          attempts++
        }
        return outcome
      },
    }),
  )
}

/** Whether the operation declares that attempts can safely run at the same time. */
function canOverlap({ operation: { semantics } }: ExecutionContext): boolean {
  return checkRepetition({ semantics, attempts: [{ status: 'outstanding' }] }).eligible
}

/**
 * Waits for an attempt that outlived its call and returns its result if that should
 * replace the outcome. The attempt may have finished already, in which case the
 * result is ready even though nothing is outstanding.
 */
async function receiveLate<T>(
  outcome: ClassifiedOutcome<T>,
  next: Continuation<T>,
): Promise<ClassifiedOutcome<T> | undefined> {
  const late = await next.waitForOutstanding()
  // A late failure explains an interrupted call, but not a newer result.
  const wasInterrupted = outcome.kind === 'timeout' || outcome.kind === 'cancelled'
  return late?.kind === 'success' || wasInterrupted ? late : undefined
}

function isRetryable(outcome: ClassifiedOutcome<unknown>): boolean {
  if (outcome.kind === 'failure' && outcome.failureSource !== 'application') return false
  if (outcome.kind === 'cancelled' || outcome.kind === 'rejected') return false
  const { retryability } = outcome.classification
  return (
    retryability === 'retryable' ||
    (retryability === 'unknown' && (outcome.kind === 'failure' || outcome.kind === 'timeout'))
  )
}
