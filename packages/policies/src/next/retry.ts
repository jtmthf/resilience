import { Countdown } from './countdown.js'
import { InterruptibleRun } from './interruptible-run.js'
import { Policy } from './policy.js'
import { RepeatPreventedError } from './repeat-prevented-error.js'
import { RejectedError } from './rejected-error.js'
import { delaysOf, type DelayAfter, type RetryDelay } from './retry-delay.js'
import { settled, type Enter, type Run } from './run.js'
import type { Allowance, Scope } from './scope.js'

export interface RetryOptions {
  /** How many more times the work can run after the first. Defaults to 2, and can be `Infinity`. */
  readonly retries?: number | undefined
  /** By default, a random part of 100 ms, which doubles each time. */
  readonly delay?: RetryDelay | undefined
  /**
   * Whether to run the work again after this error. By default, always. Never asked when no retries
   * are left, or about a `RejectedError` or `RepeatPreventedError`, which end the call.
   */
  readonly shouldRetry?: ((error: unknown) => boolean | PromiseLike<boolean>) | undefined
}

/**
 * Runs everything after it in the list again when that fails, and throws the last error if it keeps
 * failing. `retries` also limits what the pieces inside it repeat on their own.
 *
 * @throws {RangeError} if `retries` is not a whole number from 0 or Infinity, or if duration text
 * is invalid.
 * @throws {TypeError} if the delay is not a Duration, duration text, a function or a schedule.
 */
export function retry({ retries = 2, delay, shouldRetry }: RetryOptions = {}): Policy {
  if (retries !== Infinity && !(Number.isSafeInteger(retries) && retries >= 0)) {
    throw new RangeError('Expected retries to be a whole number from 0, or Infinity')
  }
  const startDelays = delaysOf(delay)
  return new Policy((next) => {
    const rules = { retries, startDelays, shouldRetry, next }
    return (scope) => new RetryRun(rules, scope)
  })
}

interface Rules extends Pick<RetryOptions, 'shouldRetry'> {
  readonly retries: number
  readonly startDelays: () => DelayAfter
  readonly next: Enter
}

// Retries without a delay give timers a turn this often, so that they can still end the call.
const ATTEMPTS_PER_TURN = 64

/** One entry into a retry, with every attempt that it makes. */
class RetryRun<T> implements Run<T>, Allowance {
  left: number
  readonly result: Promise<T>
  readonly #rules: Rules
  readonly #scope: Scope<T>
  #latest: Run<T> | undefined
  /** Earlier attempts whose work has yet to stop, so that endless retries keep no others. */
  #outstanding: readonly Run<T>[] | undefined
  #latestError: unknown

  constructor(rules: Rules, scope: Scope<T>) {
    this.#rules = rules
    this.#scope = scope
    this.left = rules.retries
    this.result = this.#settle(rules.startDelays())
  }

  async #settle(delayAfter: DelayAfter): Promise<T> {
    for (let attempt = 1; ; attempt += 1) {
      const run = this.#start()
      try {
        return await run.result
      } catch (error) {
        this.#latestError = error
        if (!(await this.#shouldRetry(error))) throw error
        if (!this.#scope.takeRetry(this)) throw error
        const delay = delayAfter(error, attempt)
        if (delay === undefined) throw error
        if (delay > 0 || attempt % ATTEMPTS_PER_TURN === 0) await this.#wait(delay)
        // The wait ends early if the call is cancelled.
        if (!this.#scope.isRepeatable) throw error
      }
      this.#outstanding = [...(this.#outstanding ?? []), run]
      void run.stopped.then(() => {
        this.#outstanding = this.#outstanding?.filter((other) => other !== run)
      })
    }
  }

  #start(): Run<T> {
    const { next } = this.#rules
    const scope = this.#scope.branch()
    scope.allowance = this
    // Nobody can interrupt an attempt unless something can cancel the call.
    const run = this.#scope.isCancellable ? new InterruptibleRun(next, scope) : next(scope)
    this.#latest = run
    return run
  }

  #shouldRetry(error: unknown): boolean | PromiseLike<boolean> {
    if (!this.#scope.isRepeatable || this.left === 0) return false
    if (RejectedError.is(error) || RepeatPreventedError.is(error)) return false
    return this.#rules.shouldRetry?.(error) ?? true
  }

  async #wait(milliseconds: number): Promise<void> {
    const scope = this.#scope.branch()
    const { promise, resolve } = Promise.withResolvers<void>()
    scope.onCancel(() => resolve())
    scope.countdown = new Countdown(milliseconds, resolve)
    await promise
    scope.detach()
  }

  get #runs(): Run<T>[] {
    return [...(this.#outstanding ?? []), ...(this.#latest ? [this.#latest] : [])]
  }

  get stopped(): Promise<PromiseSettledResult<T>> {
    return settled(this.result).then((own) => this.#howItEnded(own))
  }

  get released(): Promise<unknown> {
    return settled(this.result).then(() => Promise.all(this.#runs.map(({ released }) => released)))
  }

  /** The error of a timeout says less than how the work behind it ended, which can be a success. */
  async #howItEnded(own: PromiseSettledResult<T>): Promise<PromiseSettledResult<T>> {
    const ends = await Promise.all(this.#runs.map(({ stopped }) => stopped))
    if (own.status === 'fulfilled' || own.reason !== this.#latestError) return own
    return ends.at(-1) ?? own
  }
}
