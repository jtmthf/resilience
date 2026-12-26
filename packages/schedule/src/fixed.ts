import { Duration, type DurationInput } from '@resilience/time'
import { normalizeDuration } from './require-duration.js'
import { createSchedule, type Schedule, type ScheduleDecision } from './schedule.js'

/**
 * Permits every recurrence after the same delay, which may be zero. The delay
 * starts at evaluation, so work between evaluations adds to the interval.
 */
export function fixed(delay: DurationInput): Schedule {
  const normalized = normalizeDuration(delay)
  const decision: ScheduleDecision = Object.freeze({ type: 'continue', delay: normalized })
  return createSchedule(
    () => undefined,
    () => decision,
  )
}

/** Permits every recurrence with zero delay. */
export function immediate(): Schedule {
  return fixed(Duration.zero)
}
