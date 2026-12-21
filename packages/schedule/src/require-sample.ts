import { describeType } from './describe-type.js'

/** Requires a sample in `[0, 1)`, naming a rejected one by `label`. */
export function requireSample(value: unknown, label: string): number {
  if (typeof value !== 'number') {
    throw new TypeError(`Expected ${label} as a number, received ${describeType(value)}`)
  }
  if (!(value >= 0 && value < 1)) {
    throw new RangeError(`Expected ${label} in [0, 1), received ${value}`)
  }
  return value
}
