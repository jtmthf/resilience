import {
  registerSystemReader,
  systemInstant,
  WallClockInstant,
  type Clock,
  type MonotonicInstant,
} from './instants.js'

interface HostPerformance {
  now(): number
}

export const NANOSECONDS_PER_MILLISECOND = 1_000_000

/**
 * The production clock, reading the host's wall clock and `performance.now()`
 * on one shared system monotonic timeline. Import it from
 * `@resiliencejs/time/system` so pure time imports stay free of host ambient
 * types.
 */
export const systemClock: Clock = Object.freeze({
  wallNow(): WallClockInstant {
    return WallClockInstant.fromEpochNanoseconds(BigInt(Date.now()) * 1_000_000n)
  },

  monotonicNow,
})

function monotonicNow(): MonotonicInstant {
  return systemInstant(systemMonotonicNanoseconds())
}

registerSystemReader({
  monotonicNow,
  read: systemMonotonicNanoseconds,
})

/** The monotonic reading of `systemClock` as a number, which costs no allocation. */
export function systemMonotonicNanoseconds(): number {
  return wholeNanoseconds(globalThis.performance)
}

function wholeNanoseconds(performance: HostPerformance | undefined): number {
  if (performance === undefined || typeof performance.now !== 'function') {
    throw new Error('The system clock requires performance.now()')
  }
  const milliseconds = performance.now()
  if (typeof milliseconds !== 'number' || !Number.isFinite(milliseconds) || milliseconds < 0) {
    throw new RangeError('performance.now() must return a finite, non-negative number')
  }
  // The largest whole count that does not exceed the reading. Scaling a decimal such as 0.07
  // can land just below its count, so rounding down directly would lose a nanosecond.
  const rounded = Math.round(milliseconds * NANOSECONDS_PER_MILLISECOND)
  return rounded / NANOSECONDS_PER_MILLISECOND > milliseconds ? rounded - 1 : rounded
}
