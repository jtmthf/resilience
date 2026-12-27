import { Duration, type Clock, type DurationInput } from '@resiliencejs/time'
import { systemClock } from '@resiliencejs/time/system'
import { describeType } from './describe-type.js'
import type { Jitter } from './jitter-contract.js'
import { normalizeDuration } from './require-duration.js'
import { systemRandom, type RandomSource } from './random.js'

type MonotonicClock = Pick<Clock, 'monotonicNow'>

/** Whether a recurrence is permitted and, if so, how long to wait from the evaluation. */
export type ScheduleDecision =
  | { readonly type: 'stop' }
  | { readonly type: 'continue'; readonly delay: Duration }

/** What a step can observe about the evaluation it is deciding. */
export interface ScheduleContext<Input> {
  /** The value passed to {@link ScheduleDriver.next}. */
  readonly input: Input
  /** How many recurrences this traversal has already permitted, excluding the initial operation. */
  readonly recurrences: number
  /** The monotonic time from the creation of the driver to this evaluation. */
  readonly elapsed: Duration
  /** The delay this traversal emitted last, or undefined before its first recurrence. */
  readonly previousDelay: Duration | undefined
}

/**
 * The time and randomness available to one traversal. Pass the whole value to
 * the drivers of nested schedules, which otherwise fall back to system defaults.
 */
export interface ScheduleEnvironment {
  /**
   * Reads the instant captured for the current evaluation, or for the creation
   * of the driver during initialization. Nested drivers given this clock
   * therefore share one reading with the driver that advances them.
   */
  readonly time: MonotonicClock
  /** The random source injected into the driver. */
  readonly random: RandomSource
}

export interface ScheduleDriverOptions {
  /** Measures elapsed time. Defaults to the system clock. */
  readonly time?: MonotonicClock | undefined
  /**
   * Supplies the traversal's samples. Defaults to `systemRandom`. Give each
   * concurrent driver its own source where its samples must be reproducible.
   */
  readonly random?: RandomSource | undefined
}

/** The independent state of one traversal of a {@link Schedule}. */
export interface ScheduleDriver<Input> {
  /**
   * Decides on the next recurrence without waiting or running it. Stop is
   * terminal: later calls also stop, without reading time, drawing randomness
   * or evaluating user code.
   *
   * An error during evaluation propagates unchanged and fails the driver. Every
   * later call throws an error whose `cause` is the original one.
   */
  readonly next: (input: Input) => ScheduleDecision
}

/** A reusable, immutable rule for permitting and spacing recurrences. */
export interface Schedule<Input = unknown> {
  /** Permit at most this many recurrences, excluding the initial operation. */
  readonly limit: (count: number) => Schedule<Input>
  /** Stop when elapsed time plus the proposed delay reaches or exceeds the budget. */
  readonly limitElapsed: (budget: DurationInput) => Schedule<Input>
  /**
   * Permit a recurrence only when both schedules do, after the longer delay.
   * The other schedule is evaluated second, and not at all once this one stops.
   */
  readonly intersect: <Other>(other: Schedule<Other>) => Schedule<Input & Other>
  /** Add a fixed duration to each permitted delay. */
  readonly delay: (extra: DurationInput) => Schedule<Input>
  /** Transform each permitted delay synchronously. */
  readonly mapDelay: (transform: (delay: Duration) => Duration) => Schedule<Input>
  /** Bound each delay at this point in the chain. */
  readonly cap: (maximum: DurationInput) => Schedule<Input>
  /** Check the context before advancing, stopping when the predicate is false. */
  readonly while: <T extends Input = Input>(
    predicate: (context: ScheduleContext<T>) => boolean,
  ) => Schedule<T>
  /** Check the context before advancing, stopping when the predicate is true. */
  readonly until: <T extends Input = Input>(
    predicate: (context: ScheduleContext<T>) => boolean,
  ) => Schedule<T>
  /**
   * Restart this schedule before evaluating an input for which the predicate is
   * true. The random source keeps its position and enclosing schedules keep
   * their state. A stopped driver stays stopped.
   */
  readonly resetWhen: <T extends Input = Input>(
    predicate: (context: ScheduleContext<T>) => boolean,
  ) => Schedule<T>
  /**
   * Restart this schedule before an evaluation that follows the previous one by
   * at least the threshold. The gap includes the wait that the caller made.
   * Otherwise behaves as {@link Schedule.resetWhen}.
   */
  readonly resetAfter: (threshold: DurationInput) => Schedule<Input>
  /** Vary each permitted delay with the driver's random source. */
  readonly jittered: (jitter: Jitter) => Schedule<Input>
  /** Begins an independent traversal, from which elapsed time is measured. */
  readonly driver: (options?: ScheduleDriverOptions) => ScheduleDriver<Input>
}

const STOP: ScheduleDecision = Object.freeze({ type: 'stop' })

/**
 * Defines a schedule from custom rules. `initialize` runs once for each driver
 * and returns the state that only that traversal's steps receive. `step` may
 * mutate the state and must decide synchronously, without external I/O.
 *
 * To compose schedules, create their drivers in `initialize` with the
 * environment it receives, then advance them in `step`.
 */
export function createSchedule<State, Input = unknown>(
  initialize: (environment: ScheduleEnvironment) => State,
  step: (state: State, context: ScheduleContext<Input>) => ScheduleDecision,
): Schedule<Input> {
  return defineSchedule({ initialize, step, isTimed: true })
}

interface ScheduleDefinition<State, Input> {
  readonly initialize: (environment: ScheduleEnvironment) => State
  readonly step: (state: State, context: ScheduleContext<Input>) => ScheduleDecision
  /** False only if neither function reads the time, which drivers then never measure. */
  readonly isTimed: boolean
}

/** Schedules whose decisions stay the same however much time passes between evaluations. */
const untimed = new WeakSet()

/** Whether a schedule ignores elapsed time, so that a driver can be created late. */
export function ignoresElapsed(schedule: Schedule<never>): boolean {
  return untimed.has(schedule)
}

const noTime: ScheduleEnvironment['time'] = Object.freeze({
  monotonicNow(): never {
    throw new Error('A schedule that ignores elapsed time cannot read it')
  },
})

/** Defines a schedule that can also promise to ignore elapsed time. */
export function defineSchedule<State, Input = unknown>({
  initialize,
  step,
  isTimed,
}: ScheduleDefinition<State, Input>): Schedule<Input> {
  return scheduleFrom(
    ({ time = systemClock, random = systemRandom }: ScheduleDriverOptions = {}) => {
      const start = isTimed ? time.monotonicNow() : undefined
      let now = start
      const state = initialize(
        Object.freeze({
          time: start ? Object.freeze({ monotonicNow: () => now ?? start }) : noTime,
          random,
        }),
      )
      let status: 'ready' | 'evaluating' | 'stopped' | 'failed' = 'ready'
      let failure: unknown
      let recurrences = 0
      let previousDelay: Duration | undefined

      function evaluate(input: Input): ScheduleDecision {
        now = start && time.monotonicNow()
        const elapsed = start && now ? now.since(start) : Duration.zero
        const decision = validDecision(
          step(state, Object.freeze({ input, recurrences, elapsed, previousDelay })),
        )
        if (decision.type === 'continue') {
          recurrences += 1
          previousDelay = decision.delay
        }
        return decision
      }

      return Object.freeze({
        next(input: Input): ScheduleDecision {
          if (status === 'stopped') return STOP
          if (status === 'failed') {
            throw new Error('This schedule driver has failed; create a new one', { cause: failure })
          }
          if (status === 'evaluating') {
            throw new Error('A schedule step cannot advance its own driver')
          }
          status = 'evaluating'
          try {
            const decision = evaluate(input)
            status = decision.type === 'stop' ? 'stopped' : 'ready'
            return decision
          } catch (error) {
            status = 'failed'
            failure = error
            throw error
          }
        },
      })
    },
    { isTimed },
  )
}

/** Repeats one decision, so that every traversal can share a driver without state. */
export function constantSchedule(decision: ScheduleDecision): Schedule {
  const constant = Object.freeze(decision)
  const driver = Object.freeze({ next: (): ScheduleDecision => constant })
  return scheduleFrom(() => driver, { isTimed: false })
}

/** Adds the combinators to a source of drivers. */
function scheduleFrom<Input>(
  createDriver: Schedule<Input>['driver'],
  { isTimed }: Pick<ScheduleDefinition<never, never>, 'isTimed'>,
): Schedule<Input> {
  const schedule: Schedule<Input> = Object.freeze({
    driver: createDriver,
    limit(count: number) {
      if (!Number.isSafeInteger(count) || count < 0) {
        throw new RangeError('Recurrence limit must be a non-negative safe integer')
      }
      if (count === 0) return constantSchedule(STOP)
      return defineSchedule({
        initialize: schedule.driver,
        step: (driver, { input, recurrences }: ScheduleContext<Input>) =>
          recurrences < count ? driver.next(input) : STOP,
        isTimed,
      })
    },
    limitElapsed(budget: DurationInput) {
      const limit = normalizeDuration(budget)
      return createSchedule(
        schedule.driver,
        (driver, { input, elapsed }: ScheduleContext<Input>) => {
          const decision = driver.next(input)
          if (decision.type === 'stop') return decision
          return Duration.compare(elapsed.add(decision.delay), limit) < 0 ? decision : STOP
        },
      )
    },
    intersect<Other>(other: Schedule<Other>) {
      requireSchedule(other)
      return createSchedule(
        (environment) => ({
          left: schedule.driver(environment),
          right: deferDriver(other, environment),
        }),
        ({ left, right }, { input }: ScheduleContext<Input & Other>) => {
          const first = left.next(input)
          if (first.type === 'stop') return STOP
          const second = right.next(input)
          if (second.type === 'stop') return STOP
          return Duration.compare(first.delay, second.delay) >= 0 ? first : second
        },
      )
    },
    delay(extra: DurationInput) {
      const added = normalizeDuration(extra)
      return schedule.mapDelay((delay) => delay.add(added))
    },
    mapDelay(transform: (delay: Duration) => Duration) {
      return onDelay(schedule, (delay) => ({ type: 'continue', delay: transform(delay) }))
    },
    cap(maximum: DurationInput) {
      const limit = normalizeDuration(maximum)
      return schedule.mapDelay((delay) => (Duration.compare(delay, limit) > 0 ? limit : delay))
    },
    while<T extends Input>(predicate: (context: ScheduleContext<T>) => boolean) {
      return createSchedule(
        (environment) => deferDriver(schedule, environment),
        (driver, context: ScheduleContext<T>) =>
          predicate(context) ? driver.next(context.input) : STOP,
      )
    },
    until<T extends Input>(predicate: (context: ScheduleContext<T>) => boolean) {
      return schedule.while<T>((context) => !predicate(context))
    },
    resetWhen<T extends Input>(predicate: (context: ScheduleContext<T>) => boolean) {
      return resetting<T>(schedule, () => predicate)
    },
    resetAfter(threshold: DurationInput) {
      const gap = normalizeDuration(threshold)
      return resetting(schedule, () => {
        let previous: Duration | undefined
        return ({ elapsed }) => {
          const idle =
            previous !== undefined && Duration.compare(elapsed.subtract(previous), gap) >= 0
          previous = elapsed
          return idle
        }
      })
    },
    jittered(jitter: Jitter) {
      return jittered(schedule, jitter)
    },
  })
  if (!isTimed) untimed.add(schedule)
  return schedule
}

/** Replaces the wrapped traversal whenever a check, created for each driver, returns true. */
function resetting<Input>(
  schedule: Schedule<Input>,
  createCheck: () => (context: ScheduleContext<Input>) => boolean,
): Schedule<Input> {
  return createSchedule(
    (environment) => {
      const shouldReset = createCheck()
      let driver = deferDriver(schedule, environment)
      return (context: ScheduleContext<Input>): ScheduleDecision => {
        if (shouldReset(context)) driver = deferDriver(schedule, environment)
        return driver.next(context.input)
      }
    },
    (advance, context: ScheduleContext<Input>) => advance(context),
  )
}

/** A schedule that is never evaluated must not consume samples, even in a custom initializer. */
function deferDriver<Input>(
  schedule: Schedule<Input>,
  environment: ScheduleEnvironment,
): ScheduleDriver<Input> {
  const start = environment.time.monotonicNow()
  let driver: ScheduleDriver<Input> | undefined
  // Initialize at the original start, then follow the enclosing evaluation clock.
  const time: MonotonicClock = {
    monotonicNow: () => (driver === undefined ? start : environment.time.monotonicNow()),
  }
  return {
    next(input): ScheduleDecision {
      driver ??= schedule.driver({ time, random: environment.random })
      return driver.next(input)
    },
  }
}

function validDecision(value: unknown): ScheduleDecision {
  if (typeof value === 'object' && value !== null && 'type' in value) {
    if (value.type === 'stop') return STOP
    if (value.type === 'continue' && 'delay' in value && value.delay instanceof Duration) {
      return Object.freeze({ type: 'continue', delay: value.delay })
    }
  }
  throw new TypeError('A schedule step must return stop, or continue with a Duration')
}

/**
 * Varies every delay that a schedule emits. Samples come from the random source
 * injected into each driver. The wrapped schedule never observes the varied
 * delays, and once it stops nothing more is drawn.
 */
export function jittered<Input>(schedule: Schedule<Input>, jitter: Jitter): Schedule<Input> {
  requireJitter(jitter)
  return onDelay(schedule, (delay, { previousDelay, random }) => ({
    type: 'continue',
    delay: jitter.vary({ delay, random, previousDelay }),
  }))
}

function onDelay<Input>(
  schedule: Schedule<Input>,
  decide: (
    delay: Duration,
    context: {
      readonly previousDelay: Duration | undefined
      readonly random: RandomSource
    },
  ) => ScheduleDecision,
): Schedule<Input> {
  return defineSchedule({
    initialize: (environment) => ({
      driver: schedule.driver(environment),
      random: environment.random,
    }),
    step: ({ driver, random }, context: ScheduleContext<Input>) => {
      const decision = driver.next(context.input)
      if (decision.type === 'stop') return decision
      return decide(decision.delay, { previousDelay: context.previousDelay, random })
    },
    isTimed: !ignoresElapsed(schedule),
  })
}

/** Rejects other values at definition, notably a factory that was never called. */
function requireJitter(value: unknown): void {
  if (typeof value !== 'object' || value === null || !('vary' in value)) {
    throw new TypeError(`Expected a Jitter, received ${describeType(value)}`)
  }
}

/** Rejects other values at definition, notably a factory that was never called. */
function requireSchedule(value: unknown): void {
  if (typeof value !== 'object' || value === null || !('driver' in value)) {
    throw new TypeError(`Expected a Schedule, received ${describeType(value)}`)
  }
}
