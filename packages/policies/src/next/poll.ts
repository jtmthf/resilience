import type { Schedule } from '@resiliencejs/schedule'
import { Duration, type DurationInput } from '@resiliencejs/time'
import type { WorkContext } from './call.js'
import { Countdown } from './countdown.js'
import { onExternalAbort } from './external-abort.js'
import type { NativeSignal } from './host-types.js'
import { millisecondsOf } from './milliseconds.js'
import { PollingExhaustedError } from './polling-exhausted-error.js'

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

class PollContext implements WorkContext {
  #signal: NativeSignal | undefined

  constructor(signal: NativeSignal | undefined) {
    this.#signal = signal
  }

  get signal(): NativeSignal {
    return (this.#signal ??= new AbortController().signal)
  }
}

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
  const context = new PollContext(signal)
  try {
    const delayAfter = delaysOf(every)
    for (let checks = 1; ; checks += 1) {
      signal?.throwIfAborted()
      const pending = work(context)
      const value = await (signal ? interruptible(signal, pending) : pending)
      signal?.throwIfAborted()
      const answer = until(value)
      const accepted =
        typeof answer === 'boolean'
          ? answer
          : await (signal ? interruptible(signal, answer) : answer)
      if (accepted) return value
      signal?.throwIfAborted()
      const delay = delayAfter(value, checks)
      signal?.throwIfAborted()
      // Even a zero delay gives timers a turn, so immediate checks cannot starve cancellation.
      await pause(delay, signal)
    }
  } finally {
    signal?.throwIfAborted()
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

async function interruptible<T>(signal: AbortSignal, result: T | PromiseLike<T>): Promise<T> {
  const pending = Promise.withResolvers<T>()
  const abort = (): void => pending.reject(signal.reason)
  const unsubscribe = signal.aborted ? undefined : onExternalAbort(signal, abort)
  if (signal.aborted) abort()
  void observe(result, pending)
  try {
    return await pending.promise
  } finally {
    unsubscribe?.()
  }
}

async function observe<T>(
  result: T | PromiseLike<T>,
  { resolve, reject }: Pick<PromiseWithResolvers<T>, 'resolve' | 'reject'>,
): Promise<void> {
  try {
    resolve(await result)
  } catch (error) {
    reject(error)
  }
}

async function pause(delay: number, signal: AbortSignal | undefined): Promise<void> {
  const { promise, resolve, reject } = Promise.withResolvers<void>()
  const unsubscribe = signal && onExternalAbort(signal, () => reject(signal.reason))
  const timer = new Countdown(delay, resolve)
  try {
    await promise
  } finally {
    timer.stop()
    unsubscribe?.()
  }
}
