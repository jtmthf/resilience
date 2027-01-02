import type { Rational } from '@resiliencejs/decimal'

// In nanoseconds. Separate constants, so that reading duration text does not bundle the object too.
export const NANOSECOND = 1n
export const MICROSECOND = 1_000n
export const MILLISECOND = 1_000_000n
export const SECOND = 1_000_000_000n
export const MINUTE = 60_000_000_000n
export const HOUR = 3_600_000_000_000n
export const DAY = 86_400_000_000_000n
export const WEEK = 604_800_000_000_000n

/** A fixed unit of elapsed time. */
export type DurationUnit =
  | 'nanosecond'
  | 'microsecond'
  | 'millisecond'
  | 'second'
  | 'minute'
  | 'hour'
  | 'day'
  | 'week'

export const NANOSECONDS_PER: Readonly<Record<DurationUnit, bigint>> = {
  nanosecond: NANOSECOND,
  microsecond: MICROSECOND,
  millisecond: MILLISECOND,
  second: SECOND,
  minute: MINUTE,
  hour: HOUR,
  day: DAY,
  week: WEEK,
}

export function exactNanoseconds(quantity: Rational, nanosecondsPerUnit: bigint): bigint {
  const scaled = quantity.numerator * nanosecondsPerUnit
  if (scaled % quantity.denominator !== 0n) {
    throw new RangeError('Duration quantity does not resolve to whole nanoseconds')
  }
  return scaled / quantity.denominator
}
