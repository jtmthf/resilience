import { Duration, type TimeSource } from '@resiliencejs/time'
import { createVirtualClock } from '@resiliencejs/time/testing'

/** How far {@link lateClock} advances at a time. */
export const second: Duration = Duration.seconds(1)

/** A clock whose timers never fire, so only reading the time reveals an expiry. */
export function lateClock(): {
  readonly time: TimeSource
  readonly advance: () => void
  readonly advanceAfterNextRead: () => void
} {
  const clock = createVirtualClock()
  let advancing = false
  const time: TimeSource = {
    wallNow: () => clock.wallNow(),
    monotonicNow() {
      const now = clock.monotonicNow()
      if (advancing) clock.advanceBy(second)
      advancing = false
      return now
    },
    schedule: () => ({ cancel() {} }),
    sleep: (delay, signal) => clock.sleep(delay, signal),
  }
  return {
    time,
    advance: () => clock.advanceBy(second),
    advanceAfterNextRead: () => {
      advancing = true
    },
  }
}
