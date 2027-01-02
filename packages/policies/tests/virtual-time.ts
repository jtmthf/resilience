import { Duration } from '@resiliencejs/time'
import { createVirtualClock, type VirtualClock } from '@resiliencejs/time/testing'

export interface VirtualTime {
  /** Milliseconds since the start of the test. */
  now(): number
  /** Resolves with the value after the delay, whatever happens to any signal. */
  sleep<T>(milliseconds: number, value: T): Promise<T>
  advance(milliseconds: number): Promise<void>
  readonly pendingTimers: number
}

/**
 * Replaces the timers of the host while the test runs, as the fake timers of a test runner do. Bun
 * and Deno have none that the shared tests could use.
 */
export async function withVirtualTime(test: (time: VirtualTime) => Promise<void>): Promise<void> {
  const clock: VirtualClock = createVirtualClock()
  const { setTimeout: realSet, clearTimeout: realClear, performance: realPerformance } = globalThis
  const replacePerformance = (value: Pick<Performance, 'now'>) =>
    Object.defineProperty(globalThis, 'performance', { value, configurable: true, writable: true })
  const now = () => Number(clock.monotonicNow().nanoseconds) / 1e6
  const handles = new Map<unknown, { cancel(): void }>()
  let latest = 0
  Object.assign(globalThis, {
    setTimeout: (callback: () => void, milliseconds: number) => {
      latest += 1
      // Hosts fire a timer at once if its delay does not fit in 32 bits.
      const delay = milliseconds > 2 ** 31 - 1 ? 1 : milliseconds
      handles.set(latest, clock.schedule(Duration.milliseconds(delay), callback))
      return latest
    },
    clearTimeout: (handle: unknown) => handles.get(handle)?.cancel(),
  })
  replacePerformance({ now })
  try {
    await test({
      now,
      sleep: async (milliseconds, value) => {
        await clock.sleep(Duration.milliseconds(milliseconds))
        return value
      },
      advance: (milliseconds) => clock.advanceByAsync(Duration.milliseconds(milliseconds)),
      get pendingTimers() {
        return clock.pendingTimerCount
      },
    })
  } finally {
    replacePerformance(realPerformance)
    Object.assign(globalThis, { setTimeout: realSet, clearTimeout: realClear })
  }
}

export function caught(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => {
      throw new Error('Expected a rejection')
    },
    (error: unknown) => error,
  )
}

/** Replaces `Math.random` while the test runs. */
export async function withRandom(samples: number[], test: () => Promise<void>): Promise<void> {
  const { random } = Math
  Object.assign(Math, { random: () => samples.shift() ?? 0 })
  try {
    await test()
  } finally {
    Object.assign(Math, { random })
  }
}
