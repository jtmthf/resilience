import { decimalValue } from '@resilience/decimal'
import {
  createMonotonicTimeline,
  WallClockInstant,
  type Clock,
  type MonotonicInstant,
} from './instants.js'
import { divideRounding } from './rounding.js'

interface HostPerformance {
  now(): number
}

const timeline = createMonotonicTimeline()

/**
 * The production clock, reading the host's wall clock and `performance.now()`
 * on one shared system monotonic timeline. Import it from
 * `@resilience/time/system` so pure time imports stay free of host ambient
 * types.
 */
export const systemClock: Clock = Object.freeze({
  wallNow(): WallClockInstant {
    return WallClockInstant.fromEpochNanoseconds(BigInt(Date.now()) * 1_000_000n)
  },

  monotonicNow(): MonotonicInstant {
    return timeline.instant(systemMonotonicNanoseconds(globalThis.performance))
  },
})

function systemMonotonicNanoseconds(performance: HostPerformance | undefined): bigint {
  if (performance === undefined || typeof performance.now !== 'function') {
    throw new Error('The system clock requires performance.now()')
  }
  const milliseconds = performance.now()
  if (typeof milliseconds !== 'number' || !Number.isFinite(milliseconds) || milliseconds < 0) {
    throw new RangeError('performance.now() must return a finite, non-negative number')
  }
  const reading = decimalValue(milliseconds)
  return divideRounding({
    numerator: reading.numerator * 1_000_000n,
    denominator: reading.denominator,
    options: { roundingMode: 'floor' },
    operation: 'System clock reading',
  })
}
