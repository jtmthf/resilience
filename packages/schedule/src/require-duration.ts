import { Duration } from '@resilience/time'
import { describeType } from './describe-type.js'

/** Accepts a Duration or parses duration text at construction. */
export function requireDuration(value: unknown): Duration {
  if (value instanceof Duration) return value
  if (typeof value === 'string') return Duration.parse(value)
  throw new TypeError(`Expected a Duration or string, received ${describeType(value)}`)
}
