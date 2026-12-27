import { defineReaction } from '@resiliencejs/execution/internal'
import { Deadline, Duration, type DurationInput } from '@resiliencejs/time'
import { executable, type ExecutablePolicy } from './executable.js'

export interface DeadlineOptions {
  /** Distinguishes this deadline from others in lifecycle events. */
  readonly instance?: string | undefined
}

/**
 * Limits downstream work to one total budget, which entering the policy again
 * never renews. A duration is measured from the start of the logical operation,
 * so each operation gets its own budget. An existing Deadline is a fixed limit
 * that every operation using the policy shares. An earlier inherited deadline
 * still applies.
 *
 * At expiry the caller receives a timeout and the work is asked to stop. Work
 * that ignores the request stays outstanding. An entry with no time left
 * expires at once and starts nothing.
 *
 * @throws {TypeError} if the limit is not a Duration, string or Deadline, or the instance is not a string.
 * @throws {RangeError} if duration text is invalid.
 */
export function deadline(
  limit: DurationInput | Deadline,
  { instance }: DeadlineOptions = {},
): ExecutablePolicy {
  const parsed = typeof limit === 'string' ? Duration.parse(limit) : limit
  if (!(parsed instanceof Duration || parsed instanceof Deadline)) {
    throw new TypeError('Expected a Duration, duration text or a Deadline')
  }
  return executable(
    defineReaction({
      name: 'deadline',
      instance,
      begin: ({ context: { operation }, runtime }) => ({
        deadline:
          parsed instanceof Deadline
            ? parsed
            : Deadline.from({ start: operation.startedAt, budget: parsed, clock: runtime.time }),
      }),
    }),
  )
}
