import { Duration } from '@resiliencejs/time'
import { describeType } from './describe-type.js'

/** Accepts a Duration or parses duration text at construction. */
export function normalizeDuration(value: unknown): Duration {
  if (value instanceof Duration) return value
  if (typeof value === 'string') return Duration.parse(value)
  throw new TypeError(`Expected a Duration or string, received ${describeType(value)}`)
}

/** Rejects values that are not Durations. */
export function requireDuration(value: unknown): Duration {
  if (!(value instanceof Duration)) {
    throw new TypeError(`Expected a Duration, received ${describeType(value)}`)
  }
  return value
}
