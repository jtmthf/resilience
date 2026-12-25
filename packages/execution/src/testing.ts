import type { LifecycleEvent, LifecycleObserver } from './observation.js'

export interface RecordingObserver extends LifecycleObserver {
  /** A snapshot of the events received so far, in delivery order. */
  readonly events: readonly LifecycleEvent[]
}

/**
 * Creates an observer that records every event it receives. It reads no clock
 * of its own, so an execution on a virtual clock replays the same timings.
 */
export function createRecordingObserver(): RecordingObserver {
  const events: LifecycleEvent[] = []
  return Object.freeze({
    onEvent(event: LifecycleEvent): void {
      events.push(event)
    },
    get events() {
      return Object.freeze([...events])
    },
  })
}
