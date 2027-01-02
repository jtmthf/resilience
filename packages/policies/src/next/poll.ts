import type { Schedule } from '@resiliencejs/schedule'
import { createSubscriber } from '@resiliencejs/subscription'
import { Duration, type DurationInput } from '@resiliencejs/time'
import { PollingExhaustedError } from './polling-exhausted-error.js'
import type { WorkContext } from './call.js'
import { Countdown } from './countdown.js'
import type { NativeSignal } from './host-types.js'
import { millisecondsOf } from './milliseconds.js'

/** How long to wait after an unfinished check. A function receives its result and one-based count. */
export type PollInterval<T> =
  | DurationInput
  | ((value: T, checks: number) => DurationInput)
  | Schedule<T>

/** Spacing, acceptance and cancellation for one poll. */
export interface PollOptions<T> {
  readonly every: PollInterval<T>
  readonly until: (value: T) => boolean | PromiseLike<boolean>
  readonly signal?: NativeSignal | undefined
}

const onAbort = /* @__PURE__ */ createSubscriber<() => void>((handlers) => {
  for (const handler of handlers) handler()
})

/**
 * Checks immediately, then waits after each result that `until` rejects. Returns the first
 * accepted result. A thrown error ends the poll, and cancellation interrupts checks and waits.
 * Each poll starts its own schedule. If it stops before a result is accepted, the poll rejects
 * with `PollingExhaustedError`.
 */
export async function poll<T>(
  work: (context: WorkContext) => T | PromiseLike<T>,
  { every, until, signal }: PollOptions<T>,
): Promise<T> {
  signal?.throwIfAborted()
  const context: WorkContext = { signal: signal ?? new AbortController().signal }
  const delayAfter = delaysOf(every)
  const check = async (): Promise<{ value: T; accepted: boolean }> => {
    const value = await work(context)
    signal?.throwIfAborted()
    return { value, accepted: await until(value) }
  }
  for (let checks = 1; ; checks += 1) {
    signal?.throwIfAborted()
    const { value, accepted } = await (signal ? interruptible(signal, check) : check())
    signal?.throwIfAborted()
    if (accepted) return value
    let delay: number
    try {
      delay = delayAfter(value, checks)
    } finally {
      signal?.throwIfAborted()
    }
    // Even a zero delay gives timers a turn, so immediate checks cannot starve cancellation.
    await pause(delay, signal)
  }
}

function delaysOf<T>(every: PollInterval<T>): (value: T, checks: number) => number {
  if (typeof every === 'function') return (value, checks) => millisecondsOf(every(value, checks))
  if (typeof every !== 'object' || !('driver' in every)) {
    const delay = millisecondsOf(every)
    return () => delay
  }
  const started = performance.now()
  const driver = every.driver()
  return (value, checks) => {
    const decision = driver.next(value)
    if (decision.type === 'continue') return millisecondsOf(decision.delay)
    throw new PollingExhaustedError({
      lastValue: value,
      observations: checks,
      elapsed: Duration.nanoseconds(Math.floor((performance.now() - started) * 1e6)),
    })
  }
}

async function interruptible<T>(signal: AbortSignal, check: () => Promise<T>): Promise<T> {
  const { promise, resolve, reject } = Promise.withResolvers<T>()
  const unsubscribe = onAbort(signal, () => reject(signal.reason))
  try {
    void check().then(resolve, reject)
    return await promise
  } finally {
    unsubscribe()
  }
}

async function pause(delay: number, signal: AbortSignal | undefined): Promise<void> {
  const { promise, resolve, reject } = Promise.withResolvers<void>()
  const unsubscribe = signal && onAbort(signal, () => reject(signal.reason))
  const timer = new Countdown(delay, resolve)
  try {
    await promise
  } finally {
    timer.stop()
    unsubscribe?.()
  }
}
