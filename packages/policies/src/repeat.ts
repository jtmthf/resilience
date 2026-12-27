import {
  compose,
  definePolicy,
  type ExecutionContext,
  type ExplicitPipeline,
  type TransformPipeline,
  type TransformPolicy,
  defineTransform,
  rejected,
  success,
  UnsafeRepetitionError,
  type Continuation,
  type Outcome,
  type PolicyContext,
  type PolicyEvent,
} from '@resilience/execution'
import { immediate, type Schedule } from '@resilience/schedule'
import type { Duration, DurationInput } from '@resilience/time'
import {
  inspectCallback,
  isInterrupted,
  serialCancellation,
  type ResultPredicate,
} from './callback.js'
import { collecting, type CollectingPolicy } from './collecting.js'
import { executable, requireInstance, type ExplicitExecutablePolicy } from './executable.js'
import { Pace, requireCallLimit, resolveSchedule } from './pace.js'

/** Counts completed continuation calls within this invocation, including the initial call. */
interface RepeatProgress {
  readonly calls: number
}

export type RepeatEvent =
  | PolicyEvent<'policy.custom.repeat.scheduled', RepeatProgress & { readonly delay: Duration }>
  | PolicyEvent<'policy.custom.repeat.completed', RepeatProgress>

interface RepeatSettings {
  readonly instance?: string | undefined
  /** Positive safe integer including the first call, or Infinity for no limit. */
  readonly times?: number | undefined
  /** Repeats for as long as this accepts the latest result. Not consulted once `times` is reached. */
  readonly while?: ResultPredicate | undefined
  /** Repeats until this accepts the latest result. Not consulted once `times` is reached. */
  readonly until?: ResultPredicate | undefined
  /** A fixed delay after each call finishes and any predicate answers. Repeats immediately by default. */
  readonly interval?: DurationInput | undefined
  /** Decides whether and when to repeat, given the latest result, once any predicate answers. */
  readonly schedule?: Schedule | undefined
}

type Exclusive = ({ readonly while?: undefined } | { readonly until?: undefined }) &
  ({ readonly interval?: undefined } | { readonly schedule?: undefined })

type Stops =
  | { readonly times: number }
  | { readonly while: ResultPredicate }
  | { readonly until: ResultPredicate }
  | { readonly schedule: Schedule }

/**
 * Needs `times`, `while`, `until` or `schedule` to say when to stop. An interval alone does
 * not. Only one predicate, and only one of `interval` and `schedule`, can be present.
 */
export type RepeatOptions = RepeatSettings &
  Exclusive &
  Stops & { readonly collect?: undefined; readonly reduce?: undefined }

interface CollectionLimit {
  /** Positive safe integer. The oldest result is dropped to keep no more than this. */
  readonly limit: number
}

/** Keeps every result, which needs a finite `times`, or only the latest `limit` of them. */
export type RepeatCollectOptions = RepeatSettings & { readonly reduce?: undefined } & Exclusive &
  (
    | { readonly collect: true | CollectionLimit; readonly times: number }
    | (Stops & { readonly collect: CollectionLimit })
  )

export type RepeatReduceOptions<Input, Accumulator> = RepeatSettings &
  Exclusive &
  Stops & {
    readonly collect?: undefined
    readonly reduce: {
      /** Creates a fresh accumulator for each invocation. */
      readonly initial: (context: ExecutionContext) => Accumulator | PromiseLike<Accumulator>
      /** Updates the accumulator before deciding whether to repeat. */
      readonly step: (
        accumulator: Accumulator,
        value: Input,
      ) => Accumulator | PromiseLike<Accumulator>
    }
  }

export interface ReducingPolicy<Input, Accumulator>
  extends
    TransformPolicy<Input, Accumulator>,
    Pick<
      ExplicitPipeline<TransformPipeline<Input, Accumulator>>,
      'start' | 'execute' | 'executeOutcome'
    > {
  readonly requiresSemantics: true
}

/**
 * Repeats successful work and returns the last result, including the one that stopped it.
 * The first unsuccessful outcome ends the repetition and is returned unchanged. If another
 * call is due but would be unsafe, the outcome is a rejection with `UnsafeRepetitionError`.
 *
 * With `collect`, returns an array of the results in the order of their calls instead. An
 * unsuccessful outcome discards them. Direct execution infers the type of the array. In a
 * pipeline, state the type of each result, as in `repeat<User>({ times: 3, collect: true })`.
 *
 * With `reduce`, returns the accumulator after stepping through every success, including
 * the last. A failure discards the accumulator. Collection and reduction are exclusive.
 *
 * @throws {TypeError} if the options conflict, are of the wrong type or never say when to stop.
 * @throws {RangeError} if `times` is neither a positive safe integer nor Infinity, `times` is
 * infinite when collecting every result, or the collection limit is not a positive safe integer.
 */
export function repeat(options: RepeatOptions): ExplicitExecutablePolicy
export function repeat<Input = unknown>(options: RepeatCollectOptions): CollectingPolicy<Input>
export function repeat<Input, Accumulator>(
  options: RepeatReduceOptions<Input, Accumulator>,
): ReducingPolicy<Input, Accumulator>
export function repeat<Input, Accumulator>(
  options: RepeatOptions | RepeatCollectOptions | RepeatReduceOptions<Input, Accumulator>,
): ExplicitExecutablePolicy | CollectingPolicy | ReducingPolicy<Input, Accumulator> {
  if (typeof options !== 'object' || Array.isArray(options))
    throw new TypeError('Expected repeat options')
  const { instance, times = Infinity, collect } = options
  const { reduce } = options
  requireStopOptions(options)
  requireCallLimit('times', times)
  const rule: RepeatRule = {
    times,
    schedule: resolveSchedule(options, immediate()),
    condition: resolveCondition(options),
  }
  const definition = { name: 'repeat', instance, requiresSemantics: true } as const
  if (reduce !== undefined) {
    if (collect !== undefined) throw new TypeError('Expected either collect or reduce, not both')
    const { initial, step } = reduce
    if (typeof initial !== 'function' || typeof step !== 'function')
      throw new TypeError('Expected reduce.initial and reduce.step to be functions')
    requireInstance(instance)
    const policy = defineTransform<Input, Accumulator>({
      ...definition,
      async wrap(context, next) {
        const cancellation = serialCancellation(context)
        const seed = inspectCallback(initial(context), cancellation)
        let accumulator: Accumulator = seed.kind === 'ready' ? seed.value : await seed.promise
        const outcome = await run(rule, {
          context,
          next,
          onResult(value) {
            const result = inspectCallback(step(accumulator, value), cancellation)
            if (result.kind === 'pending')
              return result.promise.then((updated) => {
                accumulator = updated
              })
            accumulator = result.value
            return undefined
          },
        })
        return outcome.kind === 'success' ? success(accumulator) : outcome
      },
    })
    const { start, execute, executeOutcome } = compose(policy)
    return Object.freeze({ ...policy, start, execute, executeOutcome })
  }
  if (collect === undefined)
    return executable(
      definePolicy({ ...definition, wrap: (context, next) => run(rule, { context, next }) }),
    )
  const limit = resolveCollectionLimit(collect, options.times)
  // The policy accepts any value, so it also serves a caller who states a narrower Input.
  return collecting(
    defineTransform<unknown, unknown[]>({
      ...definition,
      async wrap(context, next) {
        const kept: unknown[] = []
        let oldest = 0
        const outcome = await run(rule, {
          context,
          next,
          onResult(value) {
            if (kept.length < limit) {
              kept.push(value)
            } else {
              kept[oldest] = value
              oldest = (oldest + 1) % limit
            }
          },
        })
        if (outcome.kind !== 'success') return outcome
        return success([...kept.slice(oldest), ...kept.slice(0, oldest)])
      },
    }),
  )
}

interface RepeatCondition {
  readonly predicate: ResultPredicate
  /** The answer that asks for another call. */
  readonly repeatsWhen: boolean
}

interface RepeatRule {
  readonly times: number
  readonly schedule: Schedule
  readonly condition: RepeatCondition | undefined
}

interface RepeatRun<T> {
  readonly context: PolicyContext
  readonly next: Continuation<T>
  /** Receives each successful result before anything decides whether to repeat. */
  readonly onResult?: (value: T) => void | Promise<void>
}

async function run<T>(
  { times, schedule, condition }: RepeatRule,
  { context, next, onResult }: RepeatRun<T>,
): Promise<Outcome<T>> {
  const pace = new Pace(context, { limit: times, schedule })
  const cancellation = serialCancellation(context)
  let outcome = await next()
  while (outcome.kind === 'success' && !isInterrupted(context)) {
    const update = onResult?.(outcome.value)
    if (update) await update
    if (isInterrupted(context)) break
    const { calls } = pace
    let repeats = !pace.isAtLimit
    if (repeats && condition) {
      const result = inspectCallback(condition.predicate(outcome.value, context), cancellation)
      const accepted = result.kind === 'ready' ? result.value : await result.promise
      repeats = Boolean(accepted) === condition.repeatsWhen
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
}

function resolveCondition({ while: whilst, until }: RepeatSettings): RepeatCondition | undefined {
  if (whilst) return { predicate: whilst, repeatsWhen: true }
  return until && { predicate: until, repeatsWhen: false }
}

/**
 * The most results to keep. Collecting every result keeps one for each permitted call.
 *
 * @throws {TypeError} if `collect` is neither true nor an object, or is true without `times`.
 * @throws {RangeError} if the limit is not a positive safe integer.
 */
function resolveCollectionLimit(
  collect: RepeatCollectOptions['collect'],
  times: number | undefined,
): number {
  if (collect === true) {
    if (times === undefined)
      throw new TypeError('Expected times when collecting every result, or a collection limit')
    if (times === Infinity)
      throw new RangeError('Expected finite times when collecting every result')
    return times
  }
  if (typeof collect !== 'object')
    throw new TypeError('Expected collect to be true or an object with a limit')
  const { limit } = collect
  if (!Number.isSafeInteger(limit) || limit < 1)
    throw new RangeError('Expected the collection limit to be a positive safe integer')
  return limit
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
