import type { Duration } from './duration.js'
import { createSleep } from './sleep.js'
import { systemClock } from './system-clock.js'
import type { Sleeper, Timer, TimerHandle, TimeSource } from './timers.js'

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
