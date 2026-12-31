import { Duration, MonotonicInstant } from '@resiliencejs/time'
import { createVirtualClock, type VirtualClock } from '@resiliencejs/time/testing'
import { Queue, type QueueEvent, type QueueOptions, type QueueScheduler } from '../src/index.js'

export interface Job {
  readonly name: string
  /** How many seconds after it was accepted the job is ready, or undefined to wait for closure. */
  readonly after?: number
}

/** Selects the first job that is ready, and otherwise wakes for the next one that will be. */
export const whenReady: QueueScheduler<Job> = ({ eligible, now, closed }) => {
  let wake: MonotonicInstant | undefined
  for (const entry of eligible) {
    const { after } = entry.value
    if (after === undefined) {
      if (closed) return { kind: 'select', entry }
      continue
    }
    const at = entry.enqueuedAt.add(Duration.milliseconds(after * 1_000))
    if (MonotonicInstant.compare(at, now) <= 0) return { kind: 'select', entry }
    if (wake === undefined || MonotonicInstant.compare(at, wake) < 0) wake = at
  }
  return wake === undefined ? { kind: 'wait' } : { kind: 'wake', at: wake }
}

interface DelayedQueue {
  readonly clock: VirtualClock
  readonly queue: Queue<Job>
  readonly decisions: { readonly count: number }
}

interface ChangingQueue extends DelayedQueue {
  readonly current: { schedule: QueueScheduler<Job> }
  readonly events: QueueEvent[]
  readonly types: () => QueueEvent['type'][]
}

/** A queue on a clock that the test moves, which counts the decisions of its scheduler. */
export function delayedQueue(
  options: QueueOptions<Job> = {},
  schedule: QueueScheduler<Job> = whenReady,
): DelayedQueue {
  const clock = createVirtualClock({ monotonic: Duration.hours(1) })
  const decisions = { count: 0 }
  const queue = new Queue<Job>({
    order: {
      schedule(view) {
        decisions.count++
        return schedule(view)
      },
    },
    time: clock,
    ...options,
  })
  return { clock, queue, decisions }
}

/** A queue whose scheduler a test replaces as it goes. */
export function changingQueue(options: QueueOptions<Job> = {}): ChangingQueue {
  const current: { schedule: QueueScheduler<Job> } = { schedule: whenReady }
  const events: QueueEvent[] = []
  const queue = delayedQueue({ onEvent: (event) => events.push(event), ...options }, (view) =>
    current.schedule(view),
  )
  return { ...queue, current, events, types: () => events.map(({ type }) => type) }
}
