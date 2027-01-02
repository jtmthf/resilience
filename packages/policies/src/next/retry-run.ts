import { CancellationError } from '@resiliencejs/cancellation'
import { Countdown } from './countdown.js'
import { InterruptibleRun } from './interruptible-run.js'
import { RejectedError } from './rejected-error.js'
import { RepeatPreventedError } from './repeat-prevented-error.js'
import type { DelayAfter } from './retry-delay.js'
import { settled, type Enter, type Run } from './run.js'
import type { Allowance, Scope } from './scope.js'

export interface RetryRules {
  readonly retries: number
  readonly startDelays: () => DelayAfter
  readonly shouldRetry: ((error: unknown) => boolean | PromiseLike<boolean>) | undefined
  readonly overlap: boolean
  readonly next: Enter
}

interface Try<T> {
  readonly run: Run<T>
  readonly scope: Scope<T>
}

// Retries without a delay give timers a turn this often, so that they can still end the call.
const TRIES_PER_TURN = 64

/** One entry into a retry, with every try that it makes. */
export class RetryRun<T> implements Run<T>, Allowance {
  left: number
  readonly result: Promise<T>
  readonly #rules: RetryRules
  readonly #scope: Scope<T>
  readonly #delayAfter: DelayAfter
  #latest: Try<T>
  #latestError: unknown
  /** Tries that may still run beside others, with how each ends. Created by the first failure. */
  #outstanding: Map<Try<T>, Promise<PromiseSettledResult<T>>> | undefined
  /** The first success of a try that had already failed for its caller. */
  #late: PromiseFulfilledResult<T> | undefined
  #isWon = false
  /** Ends what the loop waits for. */
  #onLate: ((value: T) => void) | undefined
  /** Ends a pause that is only needed while earlier tries run. */
  #onIdle: (() => void) | undefined

  constructor(rules: RetryRules, scope: Scope<T>) {
    this.#rules = rules
    this.#scope = scope
    this.left = rules.retries
    this.#delayAfter = rules.startDelays()
    this.#latest = this.#start()
    this.result = this.#settle()
  }

  async #settle(): Promise<T> {
    try {
      for (let count = 1; ; count += 1) {
        try {
          return await (this.#isAnyRunning ? this.#firstSuccess() : this.#latest.run.result)
        } catch (error) {
          this.#latestError = error
          this.#scope.failure = { error, order: (this.#scope.call.failures += 1) }
          const goesOn = await this.#prepareNext(error, count)
          if (this.#late) return this.#late.value
          if (!goesOn) throw error
        }
        this.#latest = this.#start()
      }
    } finally {
      this.#scope.failure = undefined
    }
  }

  #start(): Try<T> {
    const { next } = this.#rules
    const scope = this.#scope.branch()
    scope.allowance = this
    // Nobody can interrupt a try unless something can cancel the call.
    const run = this.#scope.isCancellable ? new InterruptibleRun(next, scope) : next(scope)
    return { run, scope }
  }

  get #isAnyRunning(): boolean {
    return this.#outstanding !== undefined && this.#outstanding.size > 0
  }

  /** Settles like the latest try, unless an earlier one succeeds before that. */
  #firstSuccess(): Promise<T> {
    const latest = this.#latest
    return new Promise((resolve, reject) => {
      this.#onLate = resolve
      latest.run.result.then((value) => {
        this.#win(latest)
        resolve(value)
      }, reject)
      void this.#watch(latest)
    })
  }

  /** Waits until the work can run again. Returns false if it must not, or need not. */
  async #prepareNext(error: unknown, count: number): Promise<boolean> {
    const { overlap, shouldRetry } = this.#rules
    if (!this.#scope.isRepeatable || (overlap && this.left === 0)) return false
    if (RejectedError.is(error) || RepeatPreventedError.is(error)) return false
    void this.#watch(this.#latest)
    const answer = shouldRetry?.(error) ?? true
    if (!(typeof answer === 'boolean' ? answer : await this.#answerBeforeSuccess(answer)))
      return false
    if (!overlap) await this.#pause(undefined, { onlyWhileRunning: true })
    if (!this.#scope.takeRetry(this)) return false
    const delay = this.#delayAfter(error, count)
    if (delay === undefined) return false
    if (delay > 0 || count % TRIES_PER_TURN === 0) await this.#pause(delay)
    // Gives timers a turn, so that an earlier try that succeeds at this moment is heard first.
    await this.#pause(0, { onlyWhileRunning: true })
    // A pause ends early if the call is cancelled.
    return this.#scope.isRepeatable
  }

  /** Learns how a try really ends. Its success counts even if its caller has given up on it. */
  #watch(each: Try<T>): Promise<PromiseSettledResult<T>> {
    this.#outstanding ??= new Map()
    const known = this.#outstanding.get(each)
    if (known) return known
    const end = each.run.stopped.then((settlement) => {
      this.#outstanding?.delete(each)
      if (settlement.status === 'fulfilled') {
        this.#late ??= settlement
        this.#win(each)
        this.#onLate?.(settlement.value)
      }
      if (!this.#isAnyRunning) this.#onIdle?.()
      return settlement
    })
    this.#outstanding.set(each, end)
    return end
  }

  /** Cancels every other try that can still be running. */
  #win(winner: Try<T>): void {
    if (this.#isWon) return
    this.#isWon = true
    const others = [...(this.#outstanding?.keys() ?? [])].filter((each) => each !== winner)
    if (others.length === 0) return
    const reason = new CancellationError('Another try has succeeded')
    for (const { scope } of others) scope.cancel(reason)
  }

  /** False once an earlier try has succeeded, because nobody needs the answer then. */
  #answerBeforeSuccess(answer: PromiseLike<boolean>): Promise<boolean> {
    return new Promise((resolve, reject) => {
      this.#onLate = (): void => resolve(false)
      answer.then(resolve, reject)
    })
  }

  /** Ends early if the call is cancelled, or once an earlier try has succeeded. */
  async #pause(milliseconds: number | undefined, { onlyWhileRunning = false } = {}): Promise<void> {
    if (this.#late || !this.#scope.isRepeatable) return
    if (onlyWhileRunning && !this.#isAnyRunning) return
    const scope = this.#scope.branch()
    const { promise, resolve } = Promise.withResolvers<void>()
    const end = (): void => resolve()
    scope.onCancel(end)
    this.#onLate = end
    this.#onIdle = onlyWhileRunning ? end : undefined
    if (milliseconds !== undefined) scope.countdown = new Countdown(milliseconds, end)
    await promise
    scope.countdown?.stop()
    scope.detach()
  }

  get stopped(): Promise<PromiseSettledResult<T>> {
    return settled(this.result).then((own) => this.#howItEnded(own))
  }

  get released(): Promise<unknown> {
    return settled(this.result).then(() => {
      const tries = [...(this.#outstanding?.keys() ?? []), this.#latest]
      return Promise.all(tries.map(({ run }) => run.released))
    })
  }

  /** The error of a timeout says less than how the work behind it ended, which can be a success. */
  async #howItEnded(own: PromiseSettledResult<T>): Promise<PromiseSettledResult<T>> {
    const latestEnd = await this.#watch(this.#latest)
    if (this.#outstanding) await Promise.all(this.#outstanding.values())
    if (own.status === 'fulfilled' || own.reason !== this.#latestError) return own
    return this.#late ?? latestEnd
  }
}
