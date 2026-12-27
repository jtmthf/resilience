import type { MonotonicInstant, TimeSource } from '@resiliencejs/time'
import { systemInstant, systemMonotonicNanoseconds } from '@resiliencejs/time/internal'
import { systemTimeSource } from '@resiliencejs/time/system'

/** A clock reading, kept as a number for the system clock until something asks for the instant. */
export type Reading = MonotonicInstant | number

export function readClock(time: TimeSource): Reading {
  return time === systemTimeSource ? systemMonotonicNanoseconds() : time.monotonicNow()
}

export function instantOf(reading: Reading): MonotonicInstant {
  return typeof reading === 'number' ? systemInstant(reading) : reading
}
