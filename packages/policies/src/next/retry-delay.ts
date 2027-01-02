import type { Schedule } from '@resiliencejs/schedule'
import type { DurationInput } from '@resiliencejs/time'
import { millisecondsOf } from './milliseconds.js'

/**
 * How long to wait before running the work again: always the same time, a function of the error and
 * of how many times the work has run, or a schedule. Each call starts the schedule anew, and gives
 * up once it stops.
 */
export type RetryDelay =
  | DurationInput
  | ((error: unknown, attempt: number) => DurationInput)
  | Schedule

/** The milliseconds to wait after an attempt, or undefined to give up. */
export type DelayAfter = (error: unknown, attempt: number) => number | undefined

/** Reports a mistake at once. The function that it returns starts the delays of one call. */
export function delaysOf(delay: RetryDelay | undefined): () => DelayAfter {
  if (delay === undefined) return () => randomPart
  if (typeof delay === 'object' && 'driver' in delay) return () => scheduled(delay)
  const fixed = typeof delay === 'function' ? undefined : millisecondsOf(delay)
  const delayAfter: DelayAfter =
    typeof delay === 'function'
      ? (error, attempt): number => millisecondsOf(delay(error, attempt))
      : (): number | undefined => fixed
  return () => delayAfter
}

/** Of 100 ms, which doubles after each attempt. Callers that fail together then spread out. */
function randomPart(_: unknown, attempt: number): number {
  return Math.round(Math.random() * 100 * 2 ** (attempt - 1))
}

/** Created when the call starts, because a schedule can limit the time since then. */
function scheduled(schedule: Schedule): DelayAfter {
  const driver = schedule.driver()
  return (error) => {
    const decision = driver.next(error)
    return decision.type === 'stop' ? undefined : millisecondsOf(decision.delay)
  }
}
