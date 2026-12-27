import {
  definePolicy,
  rejected,
  UnsafeRepetitionError,
  type ExecutionContext,
  type PolicyEvent,
} from '@resilience/execution'
import { fixed, immediate, type Schedule } from '@resilience/schedule'
import type { Duration, DurationInput } from '@resilience/time'
import { inspectCallback, isInterrupted, serialCancellation } from './callback.js'
import { executable, type ExplicitExecutablePolicy } from './executable.js'
import { Pace, requireCallLimit, requireSchedule } from './pace.js'

/** Counts completed continuation calls within this invocation, including the initial call. */
interface RepeatProgress {
  readonly calls: number
}

export type RepeatEvent =
  | PolicyEvent<'policy.custom.repeat.scheduled', RepeatProgress & { readonly delay: Duration }>
  | PolicyEvent<'policy.custom.repeat.completed', RepeatProgress>

type ResultPredicate = (value: unknown, context: ExecutionContext) => boolean | PromiseLike<boolean>

interface RepeatSettings {
  readonly instance?: string | undefined
  /** Positive safe integer including the first call, or Infinity for no limit. */
  readonly times?: number | undefined
  /** Repeats for as long as this accepts the latest result. Not consulted once `times` is reached. */
  readonly while?: ResultPredicate | undefined
  /** Repeats until this accepts the latest result. Not consulted once `times` is reached. */
  readonly until?: ResultPredicate | undefined
  /** A fixed delay after each call finishes. Repeats immediately by default. */
  readonly interval?: DurationInput | undefined
  /** Decides whether and when to repeat, given the latest result, measured from the end of its call. */
  readonly schedule?: Schedule | undefined
}

/**
 * Needs `times`, `while`, `until` or `schedule` to say when to stop. An interval alone does
 * not. Only one predicate, and only one of `interval` and `schedule`, can be present.
 */
export type RepeatOptions = RepeatSettings &
  ({ readonly while?: undefined } | { readonly until?: undefined }) &
  ({ readonly interval?: undefined } | { readonly schedule?: undefined }) &
  (
    | { readonly times: number }
    | { readonly while: ResultPredicate }
    | { readonly until: ResultPredicate }
    | { readonly schedule: Schedule }
  )

/**
 * Repeats successful work and returns the last result, including the one that stopped it.
 * The first unsuccessful outcome ends the repetition and is returned unchanged. If another
 * call is due but would be unsafe, the outcome is a rejection with `UnsafeRepetitionError`.
 *
 * @throws {TypeError} if the options conflict, are of the wrong type or never say when to stop.
 * @throws {RangeError} if `times` is neither a positive safe integer nor Infinity.
 */
export function repeat(options: RepeatOptions): ExplicitExecutablePolicy {
  if (typeof options !== 'object' || Array.isArray(options))
    throw new TypeError('Expected repeat options')
  const { instance, times = Infinity, while: whilst, until } = options
  requireStopOptions(options)
  requireCallLimit('times', times)
  const schedule = resolveSchedule(options)
  const predicate = whilst ?? until
  return executable(
    definePolicy({
      name: 'repeat',
      instance,
      requiresSemantics: true,
      async wrap(context, next) {
        const pace = new Pace(context, { limit: times, schedule })
        const cancellation = serialCancellation(context)
        let outcome = await next()
        while (outcome.kind === 'success' && !isInterrupted(context)) {
          const { calls } = pace
          let repeats = !pace.isAtLimit
          if (repeats && predicate) {
            const result = inspectCallback(predicate(outcome.value, context), cancellation)
            const accepted = result.kind === 'ready' ? result.value : await result.promise
            repeats = until ? !accepted : accepted
          }
          const delay = repeats ? pace.next(outcome.value) : undefined
          if (isInterrupted(context)) break
          if (delay === undefined) {
            context.emitEvent('policy.custom.repeat.completed', () => Object.freeze({ calls }))
            break
          }
          const eligibility = next.checkRepetition()
          if (!eligibility.eligible)
            return rejected(new UnsafeRepetitionError(eligibility.reason, eligibility))
          context.emitEvent('policy.custom.repeat.scheduled', () => Object.freeze({ calls, delay }))
          if (isInterrupted(context)) break
          const wait = pace.advance(delay)
          if (wait) await wait
          outcome = await next({ attemptType: 'repeat' })
        }
        return outcome
      },
    }),
  )
}

/**
 * Checks what the types cannot for JavaScript callers and widened options.
 *
 * @throws {TypeError} if nothing says when to stop, or the predicates conflict or are not functions.
 */
function requireStopOptions({ times, while: whilst, until, schedule }: RepeatSettings): void {
  if ([times, whilst, until, schedule].every((stop) => stop === undefined))
    throw new TypeError('Expected times, while, until or a schedule to say when to stop')
  if (whilst !== undefined && until !== undefined)
    throw new TypeError('Expected either while or until, not both')
  for (const predicate of [whilst, until])
    if (predicate !== undefined && typeof predicate !== 'function')
      throw new TypeError('Expected while and until to be functions')
}

/** @throws {TypeError} if both forms of spacing are present or the one supplied is invalid. */
function resolveSchedule({ interval, schedule }: RepeatSettings): Schedule {
  if (schedule === undefined) return interval === undefined ? immediate() : fixed(interval)
  if (interval !== undefined) throw new TypeError('Expected either interval or schedule, not both')
  requireSchedule(schedule)
  return schedule
}
