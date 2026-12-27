import type { ExecutionContext } from '@resilience/execution'
import type { Schedule } from '@resilience/schedule'
import type { Duration } from '@resilience/time'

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

  /** Waits before the next call and counts it. An interruption rejects with its reason. */
  async wait(delay: Duration): Promise<void> {
    // A zero-duration sleep gives host timers a turn even if every call is synchronous.
    if (delay.nanoseconds > 0n || this.#calls % YIELD_INTERVAL === 0)
      await this.#context.runtime.time.sleep(delay, this.#context.signal)
    this.#calls++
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
