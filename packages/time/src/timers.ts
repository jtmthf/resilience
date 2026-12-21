import type { Clock } from './instants.js'
import type { Duration } from './duration.js'

/** Cancelling a pending callback releases it. Later cancellations have no effect. */
export interface TimerHandle {
  cancel(): void
}

/** Schedules one-shot callbacks on a monotonic timeline. */
export interface Timer {
  /** Run once on a timer turn after at least the given duration. */
  schedule(delay: Duration, callback: () => void): TimerHandle
}

// Resolve the native signal only when the consumer includes host declarations.
type NativeSignal = typeof globalThis extends { AbortSignal: { prototype: infer Signal } }
  ? Signal
  : never

/** Waits asynchronously, yielding a timer turn even for zero duration. */
export interface Sleeper {
  /** Rejects with the signal's original reason if cancellation wins. */
  sleep(delay: Duration, signal?: NativeSignal): Promise<void>
}

/** Clock readings, callbacks and sleeps sharing one monotonic timeline. */
export interface TimeSource extends Clock, Timer, Sleeper {}
