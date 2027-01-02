import {
  definePolicy,
  failure,
  rejected,
  UnsafeRepetitionError,
  type PolicyEvent,
} from '@resiliencejs/execution'
import {
  isInterrupted,
  reportLastOutcome,
  signalIfInterruptible,
} from '@resiliencejs/execution/internal'
import { fixed, type Schedule } from '@resiliencejs/schedule'
import type { Duration, DurationInput } from '@resiliencejs/time'
import { inspectCallback, serialCancellation, type ResultPredicate } from './callback.js'
import { executable, type ExplicitExecutablePolicy } from './executable.js'
import { Pace, requireCallLimit, resolveSchedule } from './pace.js'
import { PollingExhaustedError } from './next/polling-exhausted-error.js'

/** Counts completed continuation calls within this invocation, including the initial call. */
interface PollProgress {
  readonly observations: number
}

export type PollEvent =
  | PolicyEvent<'policy.custom.poll.scheduled', PollProgress & { readonly delay: Duration }>
  | PolicyEvent<'policy.custom.poll.satisfied', PollProgress>
  | PolicyEvent<'policy.custom.poll.exhausted', PollProgress>

interface PollSettings {
  /** Accepts the observation that ends polling. Consulted after every successful observation. */
  readonly until: ResultPredicate
  readonly instance?: string | undefined
  /** Positive safe integer including the first observation, or Infinity for no limit. Defaults to 30. */
  readonly maxObservations?: number | undefined
  /** A fixed delay after each observation finishes and `until` answers. Defaults to one second. */
  readonly interval?: DurationInput | undefined
  /** Decides whether and when to observe again, given the latest value, once `until` answers. */
  readonly schedule?: Schedule | undefined
}

/** Only one of `interval` and `schedule` can be present. */
export type PollOptions = PollSettings &
  ({ readonly interval?: undefined } | { readonly schedule?: undefined })

const everySecond = fixed('1s')

/**
 * Observes at once, then again after each delay until a value is accepted, and returns that
 * value. If the limit or schedule ends polling first, the outcome is a failure with
 * `PollingExhaustedError`. The first unsuccessful outcome ends polling and is returned
 * unchanged, so place a retry inside to recover each observation. If another observation is
 * due but would be unsafe, the outcome is a rejection with `UnsafeRepetitionError`.
 *
 * @throws {TypeError} if `until` is missing, or the options conflict or are of the wrong type.
 * @throws {RangeError} if `maxObservations` is neither a positive safe integer nor Infinity, or interval text is invalid.
 */
export function poll(options: PollOptions): ExplicitExecutablePolicy {
  if (typeof options !== 'object' || Array.isArray(options))
    throw new TypeError('Expected poll options')
  const { instance, until, maxObservations = 30 } = options
  if (typeof until !== 'function') throw new TypeError('Expected until to be a function')
  requireCallLimit('maxObservations', maxObservations)
  const schedule = resolveSchedule(options, everySecond)
  return executable(
    reportLastOutcome(
      definePolicy({
        name: 'poll',
        instance,
        requiresSemantics: true,
        async wrap(context, next) {
          const { time } = context.runtime
          const startedAt = time.monotonicNow()
          const pace = new Pace(context.runtime, { limit: maxObservations, schedule })
          const cancellation = serialCancellation(context)
          let outcome = await next()
          while (outcome.kind === 'success' && !isInterrupted(context)) {
            const { calls: observations } = pace
            const result = inspectCallback(until(outcome.value, context), cancellation)
            const satisfied = result.kind === 'ready' ? result.value : await result.promise
            if (isInterrupted(context)) break
            if (satisfied) {
              context.emitEvent('policy.custom.poll.satisfied', () =>
                Object.freeze({ observations }),
              )
              break
            }
            const delay = pace.next(outcome.value)
            if (isInterrupted(context)) break
            if (delay === undefined) {
              // Observers run synchronously, so read the clock before they can add to it.
              const elapsed = time.monotonicNow().since(startedAt)
              context.emitEvent('policy.custom.poll.exhausted', () =>
                Object.freeze({ observations }),
              )
              return failure(
                new PollingExhaustedError({ lastValue: outcome.value, observations, elapsed }),
              )
            }
            const eligibility = next.checkRepetition()
            if (!eligibility.eligible)
              return rejected(new UnsafeRepetitionError(eligibility.reason, eligibility))
            context.emitEvent('policy.custom.poll.scheduled', () =>
              Object.freeze({ observations, delay }),
            )
            if (isInterrupted(context)) break
            const wait = pace.advance(delay, signalIfInterruptible(context))
            if (wait) await wait
            outcome = await next({ attemptType: 'repeat' })
          }
          return outcome
        },
      }),
    ),
  )
}
