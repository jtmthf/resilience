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
    this.#wait(milliseconds)
  }

  #wait(left: number): void {
    if (left <= 0) {
      this.#scope.cancel(new TimeoutError(`The call timed out after ${this.#milliseconds} ms`))
      return
    }
    // A host can fire a timer early, so ask the clock whether the time is really up.
    this.#timer = setTimeout(
      () => this.#wait(this.#target - performance.now()),
      Math.min(Math.ceil(left), LONGEST_TIMER),
    )
  }

  stop(): void {
    clearTimeout(this.#timer)
  }
}
