import { Duration } from '@resilience/time'
import { describeType } from './describe-type.js'

export function requireDuration(value: unknown): Duration {
  if (!(value instanceof Duration)) {
    throw new TypeError(`Expected a Duration, received ${describeType(value)}`)
  }
  return value
}
