import { Policy } from './policy.js'
import { delaysOf, type RetryDelay } from './retry-delay.js'
import { RetryRun } from './retry-run.js'

export interface RetryOptions {
  /** How many more times the work can run after the first. Defaults to 2, and can be `Infinity`. */
  readonly retries?: number | undefined
  /** By default, a random part of 100 ms, which doubles each time. */
  readonly delay?: RetryDelay | undefined
  /**
   * Whether to run the work again after this error. By default, always. Never asked about a
   * `RejectedError` or `RepeatPreventedError`, which end the call. With no retries left, asked only
   * if `overlap` is false, and the last try may still run, because it can succeed late.
   */
  readonly shouldRetry?: ((error: unknown) => boolean | PromiseLike<boolean>) | undefined
  /**
   * Whether the next try can start while an earlier one that timed out still runs. Defaults to true.
   * False waits for it to stop, and uses its result if it succeeds after all. Only a timeout around
   * the retry, or the caller, can then end the wait for work that never stops.
   */
  readonly overlap?: boolean | undefined
}

/**
 * Runs everything after it in the list again when that fails, and throws the last error if it keeps
 * failing. `retries` also limits what the pieces inside it repeat on their own. The first try to succeed
 * wins, even one that timed out and succeeds while a later one waits or runs. The others are cancelled.
 *
 * @throws {RangeError} if `retries` is not a whole number from 0 or Infinity, or if duration text
 * is invalid.
 * @throws {TypeError} if the delay is not a Duration, duration text, a function or a schedule.
 */
export function retry({
  retries = 2,
  delay,
  shouldRetry,
  overlap = true,
}: RetryOptions = {}): Policy {
  if (retries !== Infinity && !(Number.isSafeInteger(retries) && retries >= 0)) {
    throw new RangeError('Expected retries to be a whole number from 0, or Infinity')
  }
  const startDelays = delaysOf(delay)
  return new Policy((next) => {
    const rules = { retries, startDelays, shouldRetry, overlap, next }
    return (scope) => new RetryRun(rules, scope)
  })
}
