import type { Duration } from './duration.js'
import type { Sleeper, Timer, TimerHandle, TimeSource } from './timers.js'
import { decimalValue } from '@resilience/decimal'
import {
  createMonotonicTimeline,
  WallClockInstant,
  type Clock,
  type MonotonicInstant,
} from './instants.js'
import { divideRounding } from './rounding.js'
import { createSleep } from './sleep.js'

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

/** One-shot timers measured against systemClock. */
export const systemTimer: Timer = Object.freeze({
  schedule(delay: Duration, callback: () => void): TimerHandle {
    return schedule(delay, { callback })
  },
})

const MAX_HOST_MS = 2_147_483_647n

function schedule(
  delay: Duration,
  { callback, onError }: { callback: () => void; onError?: (error: unknown) => void },
): TimerHandle {
  if (typeof callback !== 'function') throw new TypeError('Expected a timer callback')
  const target = systemClock.monotonicNow().add(delay)
  let pending: (() => void) | undefined = callback
  let timeout = arm(delay)

  function arm(remaining: Duration): ReturnType<typeof setTimeout> {
    const milliseconds = remaining.toUnit('millisecond', { roundingMode: 'ceil' })
    return setTimeout(deliver, Number(milliseconds > MAX_HOST_MS ? MAX_HOST_MS : milliseconds))
  }

  function deliver(): void {
    if (!pending) return
    try {
      const now = systemClock.monotonicNow()
      if (now.nanoseconds < target.nanoseconds) {
        timeout = arm(now.until(target))
        return
      }
    } catch (error) {
      pending = undefined
      if (!onError) throw error
      onError(error)
      return
    }
    const run = pending
    pending = undefined
    run()
  }

  return {
    cancel(): void {
      if (!pending) return
      pending = undefined
      clearTimeout(timeout)
    },
  }
}

/** Cancellable waits measured against systemClock. */
export const systemSleeper: Sleeper = Object.freeze({ sleep: createSleep(schedule) })

/** The combined system clock, one-shot timer and sleeper. */
export const systemTimeSource: TimeSource = Object.freeze({
  ...systemClock,
  ...systemTimer,
  ...systemSleeper,
})
