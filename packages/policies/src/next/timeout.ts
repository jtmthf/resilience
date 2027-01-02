import type { DurationInput } from '@resiliencejs/time'
import { Countdown } from './countdown.js'
import { InterruptibleRun } from './interruptible-run.js'
import { millisecondsOf } from './milliseconds.js'
import { Policy } from './policy.js'
import { TimeoutError } from './timeout-error.js'

/**
 * How long a call may take. A function is asked at the start of each call, for example for the time
 * left until a deadline set elsewhere. Undefined means no limit.
 */
export type TimeoutLimit = DurationInput | (() => DurationInput | undefined)

/**
 * Limits how long everything after it in the list may take, each time that the call gets there.
 * At the limit the caller gets a `TimeoutError` and the signal of the work aborts, whether or not
 * the work listens. If that ends a retry, the last failure is the `cause` of the error. With no time
 * left, nothing starts.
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
    const expire = (): void => {
      const failure = scope.latestFailure
      const options = failure && { cause: failure.error }
      scope.cancel(new TimeoutError(`The call timed out after ${milliseconds} ms`, options))
    }
    if (milliseconds === 0) expire()
    else scope.countdown = new Countdown(milliseconds, expire)
    return new InterruptibleRun(next, scope)
  })
}

function askLimit(limit: () => DurationInput | undefined): number | undefined {
  const answer = limit()
  return answer === undefined ? undefined : millisecondsOf(answer)
}
