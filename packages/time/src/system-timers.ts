import { difference, sum, type Count } from './count.js'
import { deadlineAt, type Deadline } from './deadline.js'
import { countOf, type Duration } from './duration.js'
import { systemInstant } from './instants.js'
import { createSleep } from './sleep.js'
import {
  NANOSECONDS_PER_MILLISECOND,
  systemClock,
  systemMonotonicNanoseconds,
} from './system-clock.js'
import type { Sleeper, Timer, TimerHandle, TimeSource } from './timers.js'

/** One-shot timers measured against systemClock. */
export const systemTimer: Timer = Object.freeze({
  schedule(delay: Duration, callback: () => void): TimerHandle {
    return schedule(delay, { callback })
  },
})

const MAX_HOST_MS = 2_147_483_647

/** Whole milliseconds that cover the wait, or as much of it as one host timer can. */
function hostDelay(remaining: Count): number {
  // A bigint count exceeds the longest host timer, so its approximation does not matter.
  const milliseconds = Math.ceil(Number(remaining) / NANOSECONDS_PER_MILLISECOND)
  return Math.min(milliseconds, MAX_HOST_MS)
}

interface TimerHandlers {
  readonly callback: () => void
  /** Receives a failure to continue a wait, which otherwise reaches the host. */
  readonly onError?: ((error: unknown) => void) | undefined
}

// Time never runs backwards, so an earlier reading that reached a target is proof enough. Many
// timers often fire together, and reading the clock costs more than the rest of a delivery.
// Every timer starts from a fresh reading, which replaces this, so a replaced clock does too.
let latestReading = 0

function readLatest(): number {
  latestReading = systemMonotonicNanoseconds()
  return latestReading
}

/** A pending callback that rearms itself until the monotonic clock reaches its target. */
class SystemTimer implements TimerHandle {
  readonly #target: Count
  #handlers: TimerHandlers | undefined
  #timeout: ReturnType<typeof setTimeout>

  /** Waits from a reading of the clock that has just been taken. */
  constructor({ start, delay }: { start: number; delay: Count }, handlers: TimerHandlers) {
    latestReading = start
    this.#target = sum(start, delay)
    this.#handlers = handlers
    this.#timeout = this.#arm(delay)
  }

  #arm(remaining: Count): ReturnType<typeof setTimeout> {
    return setTimeout(() => this.#deliver(), hostDelay(remaining))
  }

  #deliver(): void {
    const handlers = this.#handlers
    if (handlers === undefined) return
    try {
      if (latestReading < this.#target && readLatest() < this.#target) {
        this.#timeout = this.#arm(difference(this.#target, latestReading))
        return
      }
    } catch (error) {
      this.#handlers = undefined
      if (!handlers.onError) throw error
      handlers.onError(error)
      return
    }
    this.#handlers = undefined
    handlers.callback()
  }

  cancel(): void {
    if (this.#handlers === undefined) return
    this.#handlers = undefined
    clearTimeout(this.#timeout)
  }
}

function schedule(delay: Duration, handlers: TimerHandlers): TimerHandle {
  if (typeof handlers.callback !== 'function') throw new TypeError('Expected a timer callback')
  return new SystemTimer({ delay: countOf(delay), start: systemMonotonicNanoseconds() }, handlers)
}

/** Limits from a reading of the system clock that the caller has just taken. */
export interface Budget {
  readonly start: number
  readonly budget: Duration
}

/** The deadline of a budget, without reading the clock again. */
export function systemDeadline({ start, budget }: Budget): Deadline {
  return deadlineAt({ clock: systemTimeSource, target: systemInstant(sum(start, countOf(budget))) })
}

/** Starts the timer of a budget, without reading the clock again. */
export function startSystemTimer({ start, budget }: Budget, callback: () => void): TimerHandle {
  return new SystemTimer({ start, delay: countOf(budget) }, { callback })
}

interface Sleep {
  readonly target: Count
  readonly resolve: () => void
  readonly reject: (error: unknown) => void
}

/**
 * Sleeps that share one host timer, because many operations often start the same wait
 * together. Each still ends only once the clock reaches its own target.
 */
class SleepBatch {
  readonly milliseconds: number
  #sleeps: Sleep[] = []

  constructor(milliseconds: number) {
    this.milliseconds = milliseconds
    setTimeout(() => this.#deliver(), milliseconds)
  }

  add(sleep: Sleep): void {
    this.#sleeps.push(sleep)
  }

  #deliver(): void {
    // Fake timers can deliver in the turn that started the batch.
    if (openBatch === this) openBatch = undefined
    const sleeps = this.#sleeps
    this.#sleeps = []
    try {
      const now = readLatest()
      let next: Count | undefined
      for (const sleep of sleeps) {
        if (sleep.target <= now) {
          sleep.resolve()
          continue
        }
        this.#sleeps.push(sleep)
        if (next === undefined || sleep.target < next) next = sleep.target
      }
      if (next !== undefined) setTimeout(() => this.#deliver(), hostDelay(difference(next, now)))
    } catch (error) {
      for (const { reject } of sleeps) reject(error)
    }
  }
}

/** The batch that a sleep can still join. */
let openBatch: SleepBatch | undefined

/** Waits without a signal, which nothing can cancel. */
function sleepTogether(delay: Duration): Promise<void> {
  return new Promise((resolve, reject) => {
    const count = countOf(delay)
    const target = sum(readLatest(), count)
    const milliseconds = hostDelay(count)
    if (openBatch?.milliseconds !== milliseconds) {
      const batch = new SleepBatch(milliseconds)
      openBatch = batch
      // Work that is already queued can join. Later sleeps would wait for a timer that is
      // too early for them.
      void Promise.resolve().then(() => {
        if (openBatch === batch) openBatch = undefined
      })
    }
    openBatch.add({ target, resolve, reject })
  })
}

const cancellableSleep = createSleep(schedule)

/** Cancellable waits measured against systemClock. */
export const systemSleeper: Sleeper = Object.freeze({
  sleep: (delay: Duration, signal?: AbortSignal): Promise<void> =>
    signal === undefined ? sleepTogether(delay) : cancellableSleep(delay, signal),
})

/** The combined system clock, one-shot timer and sleeper. */
export const systemTimeSource: TimeSource = Object.freeze({
  ...systemClock,
  ...systemTimer,
  ...systemSleeper,
})
