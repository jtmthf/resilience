import type { DurationInput } from '@resiliencejs/time'
import { parseDuration } from '@resiliencejs/time/internal'
import { InterruptibleRun } from './interruptible-run.js'
import { Policy } from './policy.js'
import type { Scope } from './scope.js'
import { TimeoutError } from './timeout-error.js'

/**
 * How long a call may take. A function is asked at the start of each call, for example for the time
 * left until a deadline set elsewhere. Undefined means no limit.
 */
export type TimeoutLimit = DurationInput | (() => DurationInput | undefined)

/**
 * Limits how long everything after it in the list may take, each time that the call gets there.
 * At the limit the caller gets a `TimeoutError` and the signal of the work aborts, whether or not
 * the work listens. With no time left, nothing starts.
 *
 * @throws {TypeError} if the limit is not a Duration, duration text or a function.
 * @throws {RangeError} if duration text is invalid.
 */
export function timeout(limit: TimeoutLimit): Policy {
  // Parsed once here, which also reports a mistake where it was made.
  const fixed = typeof limit === 'function' ? undefined : millisecondsOf(limit)
  return new Policy((next) => (outer) => {
    const milliseconds = typeof limit === 'function' ? askLimit(limit) : fixed
    if (milliseconds === undefined) return next(outer)
    const scope = outer.branch()
    scope.countdown = new Countdown(scope, milliseconds)
    return new InterruptibleRun(next, scope)
  })
}

function askLimit(limit: () => DurationInput | undefined): number | undefined {
  const answer = limit()
  return answer === undefined ? undefined : millisecondsOf(answer)
}

/** Reads a Duration without its class, which would add more to a bundle than the whole policy. */
function millisecondsOf(limit: DurationInput | undefined): number {
  const nanoseconds: unknown = typeof limit === 'string' ? parseDuration(limit) : limit?.nanoseconds
  if (typeof nanoseconds !== 'bigint') {
    throw new TypeError("Expected a Duration or duration text such as '10s'")
  }
  return Math.ceil(Number(nanoseconds) / 1e6)
}

// Hosts fire a longer timer at once.
const LONGEST_TIMER = 2 ** 31 - 1

/** Cancels a scope once its time is up. */
class Countdown {
  readonly #scope: Scope<unknown>
  readonly #milliseconds: number
  readonly #target: number
  #timer: ReturnType<typeof setTimeout> | undefined

  constructor(scope: Scope<unknown>, milliseconds: number) {
    this.#scope = scope
    this.#milliseconds = milliseconds
    this.#target = performance.now() + milliseconds
    if (milliseconds === 0) this.#expire()
    else this.#wait(milliseconds)
  }

  #wait(left: number): void {
    if (left <= 0) return this.#finish()
    const next = Math.min(left, LONGEST_TIMER)
    this.#timer = setTimeout(() => this.#wait(left - next), next)
  }

  /**
   * Hosts can fire a timer up to a millisecond early. A larger difference means that a test fakes
   * the timers and not the clock, so the timers decide.
   */
  #finish(): void {
    const early = this.#target - performance.now()
    if (early > 0 && early <= 1) this.#timer = setTimeout(() => this.#expire(), 1)
    else this.#expire()
  }

  #expire(): void {
    this.#scope.cancel(new TimeoutError(`The call timed out after ${this.#milliseconds} ms`))
  }

  stop(): void {
    clearTimeout(this.#timer)
  }
}
