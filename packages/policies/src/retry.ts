import {
  definePolicy,
  failure,
  type ClassifiedOutcome,
  type ExecutionContext,
  type Outcome,
  type RepetitionDenialReason,
  type PolicyEvent,
} from '@resilience/execution'
import { exponential, fullJitter, type Schedule } from '@resilience/schedule'
import type { Duration } from '@resilience/time'
import { inspectCallback, isInterrupted, serialCancellation } from './callback.js'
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

const YIELD_INTERVAL = 64
const backoff = exponential('100ms').jittered(fullJitter())

const aggregate = 'aggregateErrors'

/** Collect errors in continuation call order, separately for each retry invocation. */
export function aggregateErrors(): typeof aggregate {
  return aggregate
}

interface Exhaustion<T> extends RetryProgress {
  readonly outcome: ClassifiedOutcome<T>
}

type ExhaustionHandler = (
  final: Exhaustion<unknown>,
  context: ExecutionContext,
) => Error | PromiseLike<Error>

type InvocationStrategy = Error[] | ExhaustionHandler | undefined

export interface RetryOptions {
  /** Supply an error when the count or schedule prevents an otherwise eligible retry. */
  readonly exhaustion?: typeof aggregate | ExhaustionHandler | undefined
  /** Replaces the default decision, including for fulfilled responses. Safety still applies. */
  readonly when?:
    | ((
        outcome: ClassifiedOutcome<unknown>,
        context: ExecutionContext,
      ) => boolean | PromiseLike<boolean>)
    | undefined
  readonly instance?: string | undefined
  /** Positive safe integer including the first call, or Infinity for unlimited attempts. Defaults to three. */
  readonly maxAttempts?: number | undefined
  /** Replaces exponential backoff with full jitter starting at 100 ms. */
  readonly schedule?: Schedule<ClassifiedOutcome<unknown>> | undefined
}

/** Retries transient outcomes when the operation can safely run again. */
export function retry(options: RetryOptions = {}): ExplicitExecutablePolicy {
  if (typeof options !== 'object' || Array.isArray(options))
    throw new TypeError('Expected retry options')
  const { instance, exhaustion, when = isRetryable, maxAttempts = 3, schedule = backoff } = options
  if (exhaustion !== undefined && exhaustion !== aggregate && typeof exhaustion !== 'function')
    throw new TypeError('Expected an exhaustion handler')
  if (typeof when !== 'function') throw new TypeError('Expected when to be a function')
  if (maxAttempts !== Infinity && (!Number.isSafeInteger(maxAttempts) || maxAttempts < 1))
    throw new RangeError('Expected maxAttempts to be a positive safe integer or Infinity')
  if (typeof schedule.driver !== 'function') throw new TypeError('Expected a schedule')
  return executable(
    definePolicy({
      name: 'retry',
      instance,
      requiresSemantics: true,
      async wrap(context, next) {
        const driver = schedule.driver(context.runtime)
        const cancellation = serialCancellation(context)
        const strategy: InvocationStrategy = exhaustion === aggregate ? [] : exhaustion
        let outcome = await next()
        for (let attempts = 1; !isInterrupted(context); attempts++) {
          const result = inspectCallback(when(outcome, context), cancellation)
          const selected = result.kind === 'ready' ? result.value : await result.promise
          if (!selected || isInterrupted(context)) break
          const eligibility = next.checkRepetition()
          if (!eligibility.eligible) {
            context.emitEvent('policy.custom.retry.suppressed', () =>
              Object.freeze({ attempts, reason: eligibility.reason }),
            )
            break
          }
          if (Array.isArray(strategy)) collectError(strategy, outcome)
          const decision = attempts < maxAttempts ? driver.next(outcome) : undefined
          if (isInterrupted(context)) break
          if (decision === undefined || decision.type === 'stop') {
            context.emitEvent('policy.custom.retry.exhausted', () => Object.freeze({ attempts }))
            return exhaust({ outcome, attempts }, { context, strategy })
          }
          context.emitEvent('policy.custom.retry.scheduled', () =>
            Object.freeze({ attempts, delay: decision.delay }),
          )
          if (isInterrupted(context)) break
          // A zero-duration sleep gives host timers a turn even if every call is synchronous.
          if (decision.delay.nanoseconds > 0n || attempts % YIELD_INTERVAL === 0)
            await context.runtime.time.sleep(decision.delay, context.signal)
          outcome = await next({ attemptType: 'retry' })
        }
        return outcome
      },
    }),
  )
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

// Error.isError checks the internal brand across realms. ES2022 lacks its declaration.
const errorConstructor: ErrorConstructor & { isError?: (value: unknown) => value is Error } = Error
const isError =
  errorConstructor.isError ??
  ((value: unknown): value is Error => Object.prototype.toString.call(value) === '[object Error]')

function collectError(errors: Error[], outcome: ClassifiedOutcome<unknown>): void {
  if (outcome.kind !== 'success' && isError(outcome.error)) errors.push(outcome.error)
}

function exhaust<T>(
  final: Exhaustion<T>,
  { context, strategy }: { context: ExecutionContext; strategy: InvocationStrategy },
): Outcome<T> | Promise<Outcome<T>> {
  if (strategy === undefined || isInterrupted(context)) return final.outcome
  if (Array.isArray(strategy))
    return strategy.length === 0
      ? final.outcome
      : failure(new AggregateError(strategy, 'Retry exhausted'))
  const supplied = inspectCallback(strategy(final, context), context)
  return supplied.kind === 'ready' ? failure(supplied.value) : supplied.promise.then(failure)
}
