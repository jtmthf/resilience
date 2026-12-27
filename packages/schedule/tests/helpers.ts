import { Duration } from '@resiliencejs/time'
import { createVirtualClock } from '@resiliencejs/time/testing'
import type { Schedule, ScheduleDecision, ScheduleDriver } from '../src/index.js'

export const ms = (quantity: number): Duration => Duration.milliseconds(quantity)

/** The first delays of a fresh traversal, in nanoseconds. */
export function delays(schedule: Schedule, count: number): bigint[] {
  const driver = schedule.driver({ time: createVirtualClock() })
  return Array.from({ length: count }, () => {
    const decision = driver.next('input')
    if (decision.type === 'stop') throw new Error('Backoff must permit every recurrence')
    return decision.delay.nanoseconds
  })
}

/** Durations hide their value from structural equality, so compare their serialized form. */
export function formatDecision(decision: ScheduleDecision): string {
  return decision.type === 'stop' ? 'stop' : decision.delay.toString()
}

export function nextDelayInNanoseconds<Input>(
  driver: ScheduleDriver<Input>,
  input: Input,
): bigint | 'stop' {
  const decision = driver.next(input)
  return decision.type === 'stop' ? 'stop' : decision.delay.nanoseconds
}
