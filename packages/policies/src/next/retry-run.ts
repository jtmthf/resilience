import { Countdown } from './countdown.js'
import { InterruptibleRun } from './interruptible-run.js'
import { OutstandingTries } from './outstanding-tries.js'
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
  /** A method, which accepts a reducer of any type. It only receives what it returned itself. */
  throws(soFar: unknown, error: unknown): unknown
  readonly next: Enter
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
  #latest: Run<T>
  #latestScope: Scope<T>
  /** What the caller gets if no try succeeds. */
  #thrown: unknown
  /** Created once a failed try may still run, which most never do. */
  #outstanding: OutstandingTries<T> | undefined

  constructor(rules: RetryRules, scope: Scope<T>) {
    this.#rules = rules
    this.#scope = scope
    this.left = rules.retries
    this.#delayAfter = rules.startDelays()
    this.#latestScope = this.#newScope()
    this.#latest = this.#start()
    this.result = this.#settle()
  }

  async #settle(): Promise<T> {
    try {
      for (let count = 1; ; count += 1) {
        try {
          return await (this.#outstanding?.isAnyRunning === true
            ? this.#outstanding.firstSuccess(this.#latest, this.#latestScope)
            : this.#latest.result)
        } catch (error) {
          // A caller who has left gets their own reason.
          this.#thrown = this.#scope.cancellation ? error : this.#rules.throws(this.#thrown, error)
          if (this.#scope.isCancellable) this.#scope.call.recordFailure(this.#scope, error)
          const goesOn = await this.#prepareNext(error, count)
          if (this.#outstanding?.late) return this.#outstanding.late.value
          if (!goesOn) throw this.#thrown
        }
        this.#latestScope = this.#newScope()
        this.#latest = this.#start()
      }
    } finally {
      this.#scope.call.failures?.delete(this.#scope)
    }
  }

  #newScope(): Scope<T> {
    const scope = this.#scope.branch()
    scope.allowance = this
    return scope
  }

  #start(): Run<T> {
    const { next } = this.#rules
    const scope = this.#latestScope
    // Nobody can interrupt a try unless something can cancel the call.
    return this.#scope.isCancellable ? new InterruptibleRun(next, scope) : next(scope)
  }

  /** Waits until the work can run again. Returns false if it must not, or need not. */
  async #prepareNext(error: unknown, count: number): Promise<boolean> {
    if (!this.#canRepeat(error)) return false
    if (this.#latest.mayStillRun) void this.#watchLatest()
    const { overlap, shouldRetry } = this.#rules
    if (shouldRetry && !(await this.#answerTo(shouldRetry(error)))) return false
    if (!overlap && this.#isAnyRunning) await this.#pause(undefined, true)
    if (!this.#scope.takeRetry(this)) return false
    const delay = this.#delayAfter(error, count)
    if (delay === undefined) return false
    if (delay > 0 || count % TRIES_PER_TURN === 0) await this.#pause(delay, false)
    // Gives timers a turn, so that an earlier try that succeeds at this moment is heard first.
    if (this.#isAnyRunning) await this.#pause(0, true)
    // A pause ends early if the call is cancelled.
    return this.#scope.isRepeatable
  }

  #canRepeat(error: unknown): boolean {
    if (!this.#scope.isRepeatable) return false
    // The last try can still succeed late, and is waited for if tries must not overlap.
    if (this.left === 0 && (this.#rules.overlap || !this.#latest.mayStillRun)) return false
    return !RejectedError.is(error) && !RepeatPreventedError.is(error)
  }

  /** What the application answers, unless an earlier try succeeds before that. */
  #answerTo(answer: boolean | PromiseLike<boolean>): boolean | PromiseLike<boolean> {
    if (typeof answer === 'boolean' || !this.#outstanding) return answer
    return this.#outstanding.answerBeforeSuccess(answer)
  }

  get #isAnyRunning(): boolean {
    return this.#outstanding?.isAnyRunning === true
  }

  #watchLatest(): Promise<PromiseSettledResult<T>> {
    this.#outstanding ??= new OutstandingTries()
    return this.#outstanding.watch(this.#latest, this.#latestScope)
  }

  /**
   * Waits for a time, if there is one, or only until no earlier try runs. Ends early if the call is
   * cancelled, or once an earlier try has succeeded.
   */
  async #pause(milliseconds: number | undefined, onlyWhileRunning: boolean): Promise<void> {
    if (this.#outstanding?.late || !this.#scope.isRepeatable) return
    const scope = this.#scope.branch()
    const { promise, resolve } = Promise.withResolvers<void>()
    const end = (): void => resolve()
    scope.onCancel(end)
    if (this.#outstanding) {
      this.#outstanding.onLate = end
      this.#outstanding.onIdle = onlyWhileRunning ? end : undefined
    }
    if (milliseconds !== undefined) scope.countdown = new Countdown(milliseconds, end)
    await promise
    scope.countdown?.stop()
    scope.detach()
  }

  get mayStillRun(): boolean {
    return this.#isAnyRunning || this.#latest.mayStillRun
  }

  get stopped(): Promise<PromiseSettledResult<T>> {
    return settled(this.result).then((own) => this.#howItEnded(own))
  }

  get released(): Promise<unknown> {
    return settled(this.result).then(() => {
      // The latest can be among the others, and each can be asked only once.
      const runs = new Set(this.#outstanding?.runs).add(this.#latest)
      return Promise.all(Array.from(runs, ({ released }) => released))
    })
  }

  /** The error of a timeout says less than how the work behind it ended, which can be a success. */
  async #howItEnded(own: PromiseSettledResult<T>): Promise<PromiseSettledResult<T>> {
    const latestEnd = await this.#watchLatest()
    await this.#outstanding?.allStopped()
    if (own.status === 'fulfilled' || own.reason !== this.#thrown) return own
    return this.#outstanding?.late ?? latestEnd
  }
}
