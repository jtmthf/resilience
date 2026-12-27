import type { Rational } from '@resiliencejs/decimal'

export const NANOSECONDS_PER = {
  nanosecond: 1n,
  microsecond: 1_000n,
  millisecond: 1_000_000n,
  second: 1_000_000_000n,
  minute: 60_000_000_000n,
  hour: 3_600_000_000_000n,
  day: 86_400_000_000_000n,
  week: 604_800_000_000_000n,
} as const

export function exactNanoseconds(quantity: Rational, nanosecondsPerUnit: bigint): bigint {
  const scaled = quantity.numerator * nanosecondsPerUnit
  if (scaled % quantity.denominator !== 0n) {
    throw new RangeError('Duration quantity does not resolve to whole nanoseconds')
  }
  return scaled / quantity.denominator
}
