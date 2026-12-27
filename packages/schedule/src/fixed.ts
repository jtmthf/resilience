import { Duration, type DurationInput } from '@resiliencejs/time'
import { normalizeDuration } from './require-duration.js'
import { constantSchedule, type Schedule } from './schedule.js'

/**
 * Permits every recurrence after the same delay, which may be zero. The delay
 * starts at evaluation, so work between evaluations adds to the interval.
 */
export function fixed(delay: DurationInput): Schedule {
  return constantSchedule({ type: 'continue', delay: normalizeDuration(delay) })
}

/** Permits every recurrence with zero delay. */
export function immediate(): Schedule {
  return fixed(Duration.zero)
}
