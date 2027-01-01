import { Duration, type Clock, type DurationInput, type Timer } from '@resiliencejs/time'
import { systemTimeSource } from '@resiliencejs/time/system'

/** What an application can supply. Only some options need timers. */
export type QueueTime = Pick<Clock, 'monotonicNow'> & Partial<Timer>

export type QueueTimer = Pick<Clock, 'monotonicNow'> & Timer

const canSchedule = (time: QueueTime): time is QueueTimer => typeof time.schedule === 'function'

/**
 * The time source of an option that needs timers, by default that of the host.
 *
 * @throws {TypeError} if the source cannot start timers.
 */
export function timerFor(option: string, time: QueueTime = systemTimeSource): QueueTimer {
  if (canSchedule(time)) return time
  throw new TypeError(`${option} requires a time source that can start timers`)
}

/** @throws {TypeError | RangeError} if the text or value is not a duration. */
export function durationFrom(input: DurationInput, option: string): Duration {
  const duration = typeof input === 'string' ? Duration.parse(input) : input
  if (duration instanceof Duration) return duration
  throw new TypeError(`Expected ${option} to be a Duration or string`)
}
