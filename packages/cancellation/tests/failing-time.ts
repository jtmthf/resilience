import type { TimeSource } from '@resiliencejs/time'
import type { VirtualClock } from '@resiliencejs/time/testing'

/** A time source on the clock's timeline whose monotonic reading can be made to fail. */
export function failingTime(clock: VirtualClock): {
  readonly time: TimeSource
  readonly fail: () => void
  readonly recover: () => void
} {
  let failing = false
  const time: TimeSource = {
    wallNow: () => clock.wallNow(),
    monotonicNow: () => {
      if (failing) throw new Error('clock failed')
      return clock.monotonicNow()
    },
    schedule: (delay, callback) => clock.schedule(delay, callback),
    sleep: (delay, signal) => clock.sleep(delay, signal),
  }
  return {
    time,
    fail: () => {
      failing = true
    },
    recover: () => {
      failing = false
    },
  }
}
