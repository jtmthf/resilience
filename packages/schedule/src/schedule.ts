import { Duration, type Clock } from '@resilience/time'
import { systemClock } from '@resilience/time/system'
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
  return Object.freeze({
    driver({
      time = systemClock,
      random = systemRandom,
    }: ScheduleDriverOptions = {}): ScheduleDriver<Input> {
      const start = time.monotonicNow()
      let now = start
      const state = initialize(
        Object.freeze({ time: Object.freeze({ monotonicNow: () => now }), random }),
      )
      let status: 'ready' | 'evaluating' | 'stopped' | 'failed' = 'ready'
      let failure: unknown
      let recurrences = 0
      let previousDelay: Duration | undefined

      function evaluate(input: Input): ScheduleDecision {
        now = time.monotonicNow()
        const elapsed = now.since(start)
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
  })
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
