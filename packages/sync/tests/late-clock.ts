import { createCancellationScope, type CancellationScope } from '@resiliencejs/cancellation'
import { Deadline, Duration, type TimeSource } from '@resiliencejs/time'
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

/** A {@link lateClock} that calls back when a timer is cancelled, as a host's own clock could. */
export function cancelClock(onCancel: () => void): {
  readonly time: TimeSource
  readonly advance: () => void
} {
  const { time, advance } = lateClock()
  return { time: { ...time, schedule: () => ({ cancel: onCancel }) }, advance }
}

/** A scope whose deadline passes when told to, but whose timer never fires. */
export function lateScope(): { readonly scope: CancellationScope; readonly expire: () => void } {
  const { time, advance } = lateClock()
  const scope = createCancellationScope({ deadline: Deadline.after(second, time), time })
  return { scope, expire: advance }
}
