import { definePolicy } from '@resilience/execution'
import { Deadline, Duration, type DurationInput } from '@resilience/time'
import { executable, type ExecutablePolicy } from './executable.js'

export interface TimeoutOptions {
  /** Distinguishes this timeout from others in lifecycle events and outcomes. */
  readonly instance?: string | undefined
}

/**
 * Gives downstream work a fresh budget each time the policy is entered, so a
 * retry outside it renews the budget. An earlier inherited deadline still
 * applies. At expiry the caller receives a timeout and the work is asked to
 * stop. Work that ignores the request stays outstanding. A zero duration
 * expires at once and starts nothing.
 *
 * @throws {TypeError} if the duration is neither a Duration nor a string, or the instance is not a string.
 * @throws {RangeError} if duration text is invalid.
 */
export function timeout(
  duration: DurationInput,
  { instance }: TimeoutOptions = {},
): ExecutablePolicy {
  const budget = duration instanceof Duration ? duration : Duration.parse(duration)
  if (instance !== undefined && typeof instance !== 'string') {
    throw new TypeError('Expected the policy instance to be a string')
  }
  return executable(
    definePolicy({
      name: 'timeout',
      instance,
      wrap: ({ runtime }, next) => next({ deadline: Deadline.after(budget, runtime.time) }),
    }),
  )
}
