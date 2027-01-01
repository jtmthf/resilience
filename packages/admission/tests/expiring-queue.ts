import { Duration, type Clock, type Timer } from '@resiliencejs/time'
import { createVirtualClock, type VirtualClock } from '@resiliencejs/time/testing'
import { Queue, type QueueEvent, type QueueOptions } from '../src/index.js'

interface ExpiringQueue {
  readonly clock: VirtualClock
  /** What the queue uses, which a test can break. */
  readonly time: { monotonicNow: Clock['monotonicNow']; schedule: Timer['schedule'] }
  readonly queue: Queue<string>
  /** Each discarded value with the reason. */
  readonly discards: string[]
  readonly events: QueueEvent[]
  readonly types: () => QueueEvent['type'][]
}

/** A queue on a clock that the test moves. If its timers are `late`, they never fire. */
export function expiringQueue(
  options: QueueOptions<string> = {},
  { late = false }: { readonly late?: boolean } = {},
): ExpiringQueue {
  const clock = createVirtualClock({ monotonic: Duration.hours(1) })
  const time: ExpiringQueue['time'] = {
    monotonicNow: () => clock.monotonicNow(),
    schedule: (...timer) => (late ? { cancel() {} } : clock.schedule(...timer)),
  }
  const discards: string[] = []
  const events: QueueEvent[] = []
  const queue = new Queue<string>({
    time: {
      monotonicNow: () => time.monotonicNow(),
      schedule: (...timer) => time.schedule(...timer),
    },
    onDiscard: (value, reason) => discards.push(`${value} ${reason}`),
    onEvent: (event) => events.push(event),
    ...options,
  })
  return { clock, time, queue, discards, events, types: () => events.map(({ type }) => type) }
}
