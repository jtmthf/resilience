import { Duration } from '@resilience/time'
import type { ScheduleDecision, ScheduleDriver } from '../src/index.js'

export const ms = (quantity: number): Duration => Duration.milliseconds(quantity)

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
