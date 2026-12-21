import { Duration } from './duration.js'
import { createMonotonicTimeline, MonotonicInstant, WallClockInstant } from './instants.js'
import { createSleep } from './sleep.js'
import type { TimerHandle, TimeSource } from './timers.js'

const DEFAULT_EXECUTION_LIMIT = 10_000
const CONTINUATION_TURNS = 100

export interface VirtualClockOptions {
  /** The initial wall-clock reading. Defaults to the Unix epoch. */
  readonly wall?: WallClockInstant
  /** The initial monotonic reading, measured from the timeline's origin. Defaults to zero. */
  readonly monotonic?: Duration
  /** The most callbacks one advance may run. Defaults to 10,000. */
  readonly executionLimit?: number
}

/**
 * A TimeSource whose time moves only when a test advances it. Wall-clock and
 * monotonic readings move together, and nothing reads host time or starts a
 * host timer.
 *
 * Every advance runs due callbacks in order of their instants, then of their
 * registration, with both clocks reading each callback's own instant. Work
 * scheduled along the way also runs if it falls due within the advance.
 *
 * An advance rejects if another is in progress. If a callback throws, the
 * clock stays at that callback's instant, the original error propagates and
 * the remaining timers stay pending. Exceeding the execution limit stops the
 * same way with an {@link ExecutionLimitError}. A later advance resumes the
 * remaining timers with a fresh limit.
 *
 * The synchronous controls never run promise continuations, so code awaiting
 * a sleep resumes only after the caller yields, when the whole advance is
 * complete. The `Async` controls let continuations run before the first
 * timer, after every callback and on arrival at the final instant. Each of
 * these boundaries yields 100 microtask turns. A longer promise chain, or one
 * waiting on host work such as I/O, needs explicit coordination by the test.
 */
export interface VirtualClock extends TimeSource {
  /** How many scheduled callbacks and sleeps have yet to run or be cancelled. */
  readonly pendingTimerCount: number
  /** Corrects the wall clock without moving monotonic time or any timer. */
  setWallClock(instant: WallClockInstant): void
  /** Advances by a duration. Zero runs the work already due. */
  advanceBy(duration: Duration): void
  /** Advances to an instant on this clock's timeline, no earlier than the present. */
  advanceTo(target: MonotonicInstant): void
  /** Advances to the next timer's instant and runs everything due there. Does nothing when idle. */
  advanceToNextTimer(): void
  /** Runs timers until none remain, stopping at the last one's instant. */
  runAll(): void
  /** {@link advanceBy}, letting promise continuations run at each boundary. */
  advanceByAsync(duration: Duration): Promise<void>
  /** {@link advanceTo}, letting promise continuations run at each boundary. */
  advanceToAsync(target: MonotonicInstant): Promise<void>
  /** {@link advanceToNextTimer}, choosing the timer after the first boundary. */
  advanceToNextTimerAsync(): Promise<void>
  /** {@link runAll}, letting promise continuations run at each boundary. */
  runAllAsync(): Promise<void>
}

/** Thrown when one advance would run more callbacks than its limit allows. */
export class ExecutionLimitError extends Error {
  /** The monotonic instant at which the advance stopped. */
  readonly instant: MonotonicInstant
  /** How many callbacks the advance ran. */
  readonly executed: number
  /** How many timers were still pending, including the one that exceeded the limit. */
  readonly pending: number

  constructor({
    instant,
    executed,
    pending,
  }: {
    instant: MonotonicInstant
    executed: number
    pending: number
  }) {
    super(
      `Virtual clock stopped at ${instant.nanoseconds}ns after running ${executed} callbacks with ${pending} still pending; raise executionLimit if this is not a runaway`,
    )
    this.name = 'ExecutionLimitError'
    this.instant = instant
    this.executed = executed
    this.pending = pending
  }
}

interface PendingTimer {
  readonly target: MonotonicInstant
  callback: (() => void) | undefined
}

/** Creates an independent, manually advanced clock with its own monotonic timeline. */
export function createVirtualClock(options: VirtualClockOptions = {}): VirtualClock {
  const executionLimit = options.executionLimit ?? DEFAULT_EXECUTION_LIMIT
  if (typeof executionLimit !== 'number') {
    throw new TypeError(`Expected executionLimit as a number, received ${typeof executionLimit}`)
  }
  if (!Number.isSafeInteger(executionLimit) || executionLimit < 1) {
    throw new RangeError(
      `executionLimit must be a positive safe integer, received ${executionLimit}`,
    )
  }
  let now = createMonotonicTimeline()
    .instant(0n)
    .add(options.monotonic ?? Duration.zero)
  let wallOffset = 0n
  setWallClock(options.wall ?? WallClockInstant.fromEpochNanoseconds(0n))

  // Ordered by target, then registration.
  const queue: PendingTimer[] = []
  let advancing = false

  function setWallClock(instant: unknown): void {
    if (!(instant instanceof WallClockInstant)) {
      const received = instant === null ? 'null' : typeof instant
      throw new TypeError(`Expected a WallClockInstant, received ${received}`)
    }
    wallOffset = instant.epochNanoseconds - now.nanoseconds
  }

  function schedule(delay: Duration, callback: () => void): TimerHandle {
    if (typeof callback !== 'function') throw new TypeError('Expected a timer callback')
    const timer: PendingTimer = { target: now.add(delay), callback }
    const later = queue.findIndex(({ target }) => target.nanoseconds > timer.target.nanoseconds)
    queue.splice(later === -1 ? queue.length : later, 0, timer)
    return {
      cancel(): void {
        if (!timer.callback) return
        timer.callback = undefined
        queue.splice(queue.indexOf(timer), 1)
      },
    }
  }

  function reachable(target: MonotonicInstant): MonotonicInstant {
    if (MonotonicInstant.compare(target, now) < 0) {
      throw new RangeError('Cannot advance a virtual clock to an earlier instant')
    }
    return target
  }

  const nextInstant = (): MonotonicInstant => queue[0]?.target ?? now

  function begin(): void {
    if (advancing) throw new Error('The virtual clock is already advancing')
    advancing = true
  }

  /** Runs the next timer due by `end`, or any next timer without one. */
  function runNext(end: MonotonicInstant | undefined, executed: number): boolean {
    const timer = queue[0]
    if (!timer || (end && timer.target.nanoseconds > end.nanoseconds)) return false
    if (executed === executionLimit)
      throw new ExecutionLimitError({ instant: now, executed, pending: queue.length })
    queue.shift()
    now = timer.target
    const run = timer.callback
    timer.callback = undefined
    run?.()
    return true
  }

  /** Runs all work due by the resolved end, or until the queue is empty without one. */
  function advance(resolveEnd: () => MonotonicInstant | undefined): void {
    begin()
    try {
      const end = resolveEnd()
      let executed = 0
      while (runNext(end, executed)) executed += 1
      if (end) now = end
    } finally {
      advancing = false
    }
  }

  async function advanceAsync(resolveEnd: () => MonotonicInstant | undefined): Promise<void> {
    begin()
    try {
      await runContinuations()
      const end = resolveEnd()
      let executed = 0
      for (;;) {
        if (runNext(end, executed)) {
          executed += 1
        } else if (end && now.nanoseconds < end.nanoseconds) {
          now = end
        } else {
          return
        }
        await runContinuations()
      }
    } finally {
      advancing = false
    }
  }

  return Object.freeze({
    wallNow: () => WallClockInstant.fromEpochNanoseconds(now.nanoseconds + wallOffset),
    monotonicNow: () => now,
    schedule,
    sleep: createSleep((delay, { callback }) => schedule(delay, callback)),
    get pendingTimerCount() {
      return queue.length
    },
    setWallClock,
    advanceBy: (duration: Duration) => advance(() => now.add(duration)),
    advanceTo: (target: MonotonicInstant) => advance(() => reachable(target)),
    advanceToNextTimer: () => advance(nextInstant),
    runAll: () => advance(() => undefined),
    advanceByAsync: (duration: Duration) => advanceAsync(() => now.add(duration)),
    advanceToAsync: (target: MonotonicInstant) => advanceAsync(() => reachable(target)),
    advanceToNextTimerAsync: () => advanceAsync(nextInstant),
    runAllAsync: () => advanceAsync(() => undefined),
  })
}

/** Yields a fixed number of microtask turns, which needs no host timer to drain the queue. */
async function runContinuations(): Promise<void> {
  for (let turn = 0; turn < CONTINUATION_TURNS; turn += 1) await Promise.resolve()
}
