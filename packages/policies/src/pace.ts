import type { ExecutionContext, ExecutionRuntime } from '@resilience/execution'
import { fixed, type Schedule } from '@resilience/schedule'
import { Duration, type DurationInput } from '@resilience/time'

const YIELD_INTERVAL = 64

interface PaceOptions<Input> {
  /** The most calls that one invocation can make, including the first. */
  readonly limit: number
  readonly schedule: Schedule<Input>
  /** Whether the schedule can start at its first decision, because it ignores elapsed time. */
  readonly startsLate?: boolean | undefined
}

/** Counts and spaces the continuation calls of one policy invocation, which makes the first at once. */
export class Pace<Input> {
  readonly #runtime: ExecutionRuntime
  readonly #schedule: Schedule<Input>
  #driver: ReturnType<Schedule<Input>['driver']> | undefined
  readonly #limit: number
  #calls = 1
  /** Kept because a failed driver reports a different error the next time. */
  #failure: { readonly error: unknown } | undefined

  constructor(runtime: ExecutionRuntime, { limit, schedule, startsLate }: PaceOptions<Input>) {
    this.#runtime = runtime
    this.#schedule = schedule
    // Its elapsed time counts from the first call.
    if (startsLate !== true) this.#driver = schedule.driver(runtime)
    this.#limit = limit
  }

  /** Calls made so far, including the first. */
  get calls(): number {
    return this.#calls
  }

  get isAtLimit(): boolean {
    return this.#calls >= this.#limit
  }

  /** The delay before another call, or undefined if the limit or schedule permits none. */
  next(input: Input): Duration | undefined {
    if (this.isAtLimit) return undefined
    if (this.#failure) throw this.#failure.error
    let decision
    try {
      this.#driver ??= this.#schedule.driver(this.#runtime)
      decision = this.#driver.next(input)
    } catch (error) {
      this.#failure = { error }
      throw error
    }
    return decision.type === 'stop' ? undefined : decision.delay
  }

  /**
   * Counts the next call and returns the wait before it, which rejects with the reason of the
   * signal. Returns undefined if the call can follow at once, so awaiting it would only
   * add a microtask in which repetition could become unsafe.
   */
  advance(delay: Duration, signal?: ExecutionContext['signal']): Promise<void> | undefined {
    // A zero-duration sleep gives host timers a turn even if every call is synchronous.
    const sleeps = !delay.equals(Duration.zero) || this.#calls % YIELD_INTERVAL === 0
    this.#calls++
    return sleeps ? this.#runtime.time.sleep(delay, signal) : undefined
  }
}

/** @throws {RangeError} if the limit is neither a positive safe integer nor Infinity. */
export function requireCallLimit(name: string, limit: number): void {
  if (limit !== Infinity && (!Number.isSafeInteger(limit) || limit < 1))
    throw new RangeError(`Expected ${name} to be a positive safe integer or Infinity`)
}

/** @throws {TypeError} if the value is not a schedule, such as a factory that was never called. */
export function requireSchedule(schedule: Schedule<never>): void {
  if (typeof schedule.driver !== 'function') throw new TypeError('Expected a schedule')
}

interface Spacing {
  readonly interval?: DurationInput | undefined
  readonly schedule?: Schedule | undefined
}

/** @throws {TypeError} if both forms of spacing are present or the one supplied is invalid. */
export function resolveSchedule({ interval, schedule }: Spacing, otherwise: Schedule): Schedule {
  if (schedule === undefined) return interval === undefined ? otherwise : fixed(interval)
  if (interval !== undefined) throw new TypeError('Expected either interval or schedule, not both')
  requireSchedule(schedule)
  return schedule
}
