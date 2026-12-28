import {
  checkRepetition,
  definePolicy,
  failure,
  type ClassifiedOutcome,
  type Continuation,
  type ExecutionContext,
  type ExecutionRuntime,
  type Outcome,
  type RepetitionDenialReason,
  type PolicyContext,
  type PolicyEvent,
} from '@resiliencejs/execution'
import {
  isInterrupted,
  defineReaction,
  reportLastOutcome,
  signalIfInterruptible,
  type Repetition,
} from '@resiliencejs/execution/internal'
import { exponential, fullJitter, type Schedule } from '@resiliencejs/schedule'
import { ignoresElapsed } from '@resiliencejs/schedule/internal'
import type { Duration } from '@resiliencejs/time'
import { inspectCallback, serialCancellation } from './callback.js'
import { executable, type ExplicitExecutablePolicy } from './executable.js'
import { Pace, requireCallLimit, requireSchedule } from './pace.js'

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
  /**
   * What to do when a retry could unsafely overlap an attempt that outlived its
   * call. By default, `suppress` keeps the original outcome. `wait` waits for the
   * attempt, even after the last permitted call. `when` decides whether to accept
   * a late success. After a late failure, the original outcome stands and another
   * call runs only if it is now safe. Only cancellation or an enclosing deadline
   * ends the wait early. Semantics that allow overlap never wait.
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
    exhaustion,
    when = isRetryable,
    maxAttempts = 3,
    schedule = backoff,
    onOutstanding = 'suppress',
  } = options
  requireExhaustion(exhaustion)
  if (typeof when !== 'function') throw new TypeError('Expected when to be a function')
  requireCallLimit('maxAttempts', maxAttempts)
  requireSchedule(schedule)
  if (!['suppress', 'wait'].includes(onOutstanding))
    throw new TypeError("Expected onOutstanding to be 'suppress' or 'wait'")
  const rule: RetryRule = { exhaustion, when, onOutstanding }
  const definition = { name: 'retry', instance, requiresSemantics: true } as const
  const paceOptions = { limit: maxAttempts, schedule }
  const createPace = (runtime: ExecutionRuntime): Repetition => new Pace(runtime, paceOptions)
  // Without anything to report or collect, only the schedule decides about another call.
  const isAutomatic = when === isRetryable && exhaustion === undefined
  // The first call can run before anything is prepared unless the schedule measures from it.
  if (ignoresElapsed(schedule))
    return executable(
      reportLastOutcome(
        defineReaction({
          ...definition,
          isPrivate: when === isRetryable && typeof exhaustion !== 'function',
          answer: (outcome) =>
            when === isRetryable && !isRetryable(outcome) ? outcome : undefined,
          repeat: isAutomatic ? createPace : undefined,
          respond(outcome, call) {
            const { context, next } = call
            const pace = call.repetition ?? createPace(context.runtime)
            return recover(rule, { context, next, pace, first: outcome })
          },
        }),
      ),
    )
  return executable(
    reportLastOutcome(
      definePolicy({
        ...definition,
        async wrap(context, next) {
          const pace = createPace(context.runtime)
          return recover(rule, { context, next, pace, first: await next() })
        },
      }),
    ),
  )
}

interface RetryRule {
  readonly exhaustion: RetryOptions['exhaustion']
  readonly when: NonNullable<RetryOptions['when']>
  readonly onOutstanding: RetryOptions['onOutstanding']
}

interface Recovery<T> {
  readonly context: PolicyContext
  readonly next: Continuation<T>
  readonly pace: Repetition
  /** The outcome of the first call. */
  readonly first: ClassifiedOutcome<T>
}

/** Repeats the calls until an outcome is final and returns it. */
async function recover<T>(
  { exhaustion, when, onOutstanding }: RetryRule,
  { context, next, pace, first }: Recovery<T>,
): Promise<Outcome<T>> {
  const cancellation = serialCancellation(context)
  const waits = shouldWait(onOutstanding, context)
  const strategy = createStrategy(exhaustion)
  let outcome = first
  while (!isInterrupted(context)) {
    const result = inspectCallback(when(outcome, context), cancellation)
    const selected = result.kind === 'ready' ? result.value : await result.promise
    if (!selected) break
    // The attempt may have finished already, so its result can be ready even
    // though nothing is outstanding.
    const late = waits ? await next.waitForOutstanding() : undefined
    if (isInterrupted(context)) break
    if (late?.kind === 'success') {
      outcome = late
      continue
    }
    const { calls: attempts } = pace
    const eligibility = next.checkRepetition()
    if (!eligibility.eligible) {
      context.emitEvent('policy.custom.retry.suppressed', () =>
        Object.freeze({ attempts, reason: eligibility.reason }),
      )
      break
    }
    collectError(strategy, outcome)
    const delay = pace.next(outcome)
    if (isInterrupted(context)) break
    if (delay === undefined) {
      context.emitEvent('policy.custom.retry.exhausted', () => Object.freeze({ attempts }))
      return exhaust({ outcome, attempts }, { context, strategy })
    }
    context.emitEvent('policy.custom.retry.scheduled', () => Object.freeze({ attempts, delay }))
    if (isInterrupted(context)) break
    const wait = pace.advance(delay, signalIfInterruptible(context))
    if (wait) await wait
    outcome = await next({ attemptType: 'retry' })
  }
  return outcome
}

/** Waiting only helps when the operation does not let attempts run at the same time. */
function shouldWait(
  onOutstanding: RetryOptions['onOutstanding'],
  { operation: { semantics } }: ExecutionContext,
): boolean {
  if (onOutstanding !== 'wait') return false
  return !checkRepetition({ semantics, attempts: [{ status: 'outstanding' }] }).eligible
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

// Error.isError checks the internal brand across realms. ES2024 lacks its declaration.
const errorConstructor: ErrorConstructor & { isError?: (value: unknown) => value is Error } = Error
const isError =
  errorConstructor.isError ??
  ((value: unknown): value is Error => Object.prototype.toString.call(value) === '[object Error]')

/** @throws {TypeError} if the exhaustion strategy is present but not one that retry accepts. */
function requireExhaustion(exhaustion: unknown): void {
  if (exhaustion !== undefined && exhaustion !== aggregate && typeof exhaustion !== 'function')
    throw new TypeError('Expected an exhaustion handler')
}

/** Each invocation that aggregates needs a list of its own. */
function createStrategy(exhaustion: RetryOptions['exhaustion']): InvocationStrategy {
  return exhaustion === aggregate ? [] : exhaustion
}

function collectError(strategy: InvocationStrategy, outcome: ClassifiedOutcome<unknown>): void {
  if (Array.isArray(strategy) && outcome.kind !== 'success' && isError(outcome.error))
    strategy.push(outcome.error)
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
