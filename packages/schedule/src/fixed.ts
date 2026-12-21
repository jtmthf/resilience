import { Duration } from '@resilience/time'
import { describeType } from './describe-type.js'
import { createSchedule, type Schedule, type ScheduleDecision } from './schedule.js'

/**
 * Permits every recurrence after the same delay, which may be zero. The delay
 * starts at evaluation, so work between evaluations adds to the interval.
 */
export function fixed(delay: Duration): Schedule {
  const value: unknown = delay
  if (!(value instanceof Duration)) {
    throw new TypeError(`Expected a Duration, received ${describeType(value)}`)
  }
  const decision: ScheduleDecision = Object.freeze({ type: 'continue', delay })
  return createSchedule(
    () => undefined,
    () => decision,
  )
}

/** Permits every recurrence with zero delay. */
export function immediate(): Schedule {
  return fixed(Duration.zero)
}
