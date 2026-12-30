import { createCancellationScope, type CancellationScope } from '@resiliencejs/cancellation'
import { Deadline, Duration } from '@resiliencejs/time'
import { createVirtualClock } from '@resiliencejs/time/testing'

const second = Duration.seconds(1)

/**
 * A scope whose deadline passes when told to, but whose timer never fires, so
 * only reading the scope reveals the expiry. `onRead` runs whenever the clock is read.
 */
export function lateScope(onRead: () => void = () => {}): {
  readonly scope: CancellationScope
  readonly expire: () => void
} {
  const clock = createVirtualClock()
  const time = {
    monotonicNow: () => {
      onRead()
      return clock.monotonicNow()
    },
    schedule: () => ({ cancel() {} }),
  }
  const scope = createCancellationScope({ deadline: Deadline.after(second, time), time })
  return { scope, expire: () => clock.advanceBy(second) }
}
