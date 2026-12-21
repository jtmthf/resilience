import type { Duration } from './duration.js'
import type { Sleeper, Timer, TimerHandle, TimeSource } from './timers.js'
import { decimalValue } from './decimal.js'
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
    return timeline.instant(systemMonotonicNanoseconds())
  },
})

function systemMonotonicNanoseconds(): bigint {
  const performance = (globalThis as { readonly performance?: HostPerformance }).performance
  if (performance === undefined || typeof performance.now !== 'function') {
    throw new Error('The system clock requires performance.now()')
  }
  const milliseconds = performance.now()
  if (typeof milliseconds !== 'number' || !Number.isFinite(milliseconds) || milliseconds < 0) {
    throw new RangeError('performance.now() must return a finite, non-negative number')
  }
  const reading = decimalValue(milliseconds)
  return divideRounding(
    reading.numerator * 1_000_000n,
    reading.denominator,
    { roundingMode: 'floor' },
    'System clock reading',
  )
}

/** One-shot timers measured against systemClock. */
export const systemTimer: Timer = Object.freeze({
  schedule(delay: Duration, callback: () => void) {
    return schedule(delay, callback)
  },
})

const MAX_HOST_MS = 2_147_483_647n

function schedule(
  delay: Duration,
  callback: (() => void) | undefined,
  onError?: (error: unknown) => void,
): TimerHandle {
  if (typeof callback !== 'function') throw new TypeError('Expected a timer callback')
  const target = systemClock.monotonicNow().add(delay)
  let timeout = arm(delay)

  function arm(remaining: Duration) {
    const milliseconds = remaining.toUnit('millisecond', { roundingMode: 'ceil' })
    return setTimeout(deliver, Number(milliseconds > MAX_HOST_MS ? MAX_HOST_MS : milliseconds))
  }

  function deliver() {
    if (!callback) return
    try {
      const now = systemClock.monotonicNow()
      if (now.nanoseconds < target.nanoseconds) {
        timeout = arm(now.until(target))
        return
      }
    } catch (error) {
      callback = undefined
      if (!onError) throw error
      onError(error)
      return
    }
    const run = callback
    callback = undefined
    run()
  }

  return {
    cancel() {
      if (!callback) return
      callback = undefined
      clearTimeout(timeout)
    },
  }
}

/** Cancellable waits measured against systemClock. */
export const systemSleeper: Sleeper = Object.freeze({ sleep })

function sleep(delay: Duration, input?: AbortSignal): Promise<void> {
  if (input?.aborted) return Promise.reject(input.reason)
  return new Promise<void>((resolve, reject) => {
    // Other listeners on the input can stop propagation of its abort event.
    const signal = input && AbortSignal.any([input])
    const timer = schedule(
      delay,
      () => {
        signal?.removeEventListener('abort', abort)
        resolve()
      },
      fail,
    )
    function fail(error: unknown) {
      signal?.removeEventListener('abort', abort)
      reject(error)
    }
    function abort() {
      timer.cancel()
      reject(signal?.reason)
    }
    try {
      signal?.addEventListener('abort', abort, { once: true })
    } catch (error) {
      timer.cancel()
      fail(error)
    }
  })
}

/** The combined system clock, one-shot timer and sleeper. */
export const systemTimeSource: TimeSource = Object.freeze({
  ...systemClock,
  ...systemTimer,
  ...systemSleeper,
})
