import type { ExecutionContext } from '@resilience/execution'
import { fixed, type Schedule } from '@resilience/schedule'
import type { Duration, DurationInput } from '@resilience/time'

const YIELD_INTERVAL = 64

interface PaceOptions<Input> {
  /** The most calls that one invocation can make, including the first. */
  readonly limit: number
  readonly schedule: Schedule<Input>
}

/** Counts and spaces the continuation calls of one policy invocation, which makes the first at once. */
export class Pace<Input> {
  readonly #context: ExecutionContext
  readonly #driver: ReturnType<Schedule<Input>['driver']>
  readonly #limit: number
  #calls = 1

  constructor(context: ExecutionContext, { limit, schedule }: PaceOptions<Input>) {
    this.#context = context
    this.#driver = schedule.driver(context.runtime)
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
    const decision = this.#driver.next(input)
    return decision.type === 'stop' ? undefined : decision.delay
  }

  /**
   * Counts the next call and returns the wait before it, which rejects with the reason for an
   * interruption. Returns undefined if the call can follow at once, so awaiting it would only
   * add a microtask in which repetition could become unsafe.
   */
  advance(delay: Duration): Promise<void> | undefined {
    // A zero-duration sleep gives host timers a turn even if every call is synchronous.
    const sleeps = delay.nanoseconds > 0n || this.#calls % YIELD_INTERVAL === 0
    this.#calls++
    return sleeps ? this.#context.runtime.time.sleep(delay, this.#context.signal) : undefined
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
