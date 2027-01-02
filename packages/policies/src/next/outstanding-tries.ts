import { CancellationError } from '@resiliencejs/cancellation'
import type { Run } from './run.js'
import type { Scope } from './scope.js'

interface Try<T> {
  readonly scope: Scope<T>
  readonly end: Promise<PromiseSettledResult<T>>
}

/** The tries of one retry that can run beside each other. The first to succeed wins. */
export class OutstandingTries<T> {
  readonly #running = new Map<Run<T>, Try<T>>()
  /** The first success of a try that had already failed for its caller. */
  late: PromiseFulfilledResult<T> | undefined
  #isWon = false
  /** Ends what the retry waits for. */
  onLate: ((value: T) => void) | undefined
  /** Ends a pause that is only needed while tries run. */
  onIdle: (() => void) | undefined

  get isAnyRunning(): boolean {
    return this.#running.size > 0
  }

  get runs(): Iterable<Run<T>> {
    return this.#running.keys()
  }

  /** Learns how a try really ends. Its success counts even if its caller has given up on it. */
  watch(run: Run<T>, scope: Scope<T>): Promise<PromiseSettledResult<T>> {
    const known = this.#running.get(run)
    if (known) return known.end
    const end = run.stopped.then((settlement) => {
      this.#running.delete(run)
      if (settlement.status === 'fulfilled') {
        this.late ??= settlement
        this.#win(run)
        this.onLate?.(settlement.value)
      }
      if (!this.isAnyRunning) this.onIdle?.()
      return settlement
    })
    this.#running.set(run, { scope, end })
    return end
  }

  /** Settles like a new try, unless an earlier one succeeds before that. */
  firstSuccess(run: Run<T>, scope: Scope<T>): Promise<T> {
    return new Promise((resolve, reject) => {
      this.onLate = resolve
      run.result.then((value) => {
        this.#win(run)
        resolve(value)
      }, reject)
      void this.watch(run, scope)
    })
  }

  /** Cancels every other try that can still be running. */
  #win(winner: Run<T>): void {
    if (this.#isWon) return
    this.#isWon = true
    const others = [...this.#running].filter(([run]) => run !== winner)
    if (others.length === 0) return
    const reason = new CancellationError('Another try has succeeded')
    for (const [, { scope }] of others) scope.cancel(reason)
  }

  /** False once a try has succeeded, because nobody needs the answer then. */
  answerBeforeSuccess(answer: PromiseLike<boolean>): Promise<boolean> {
    return new Promise((resolve, reject) => {
      // The success can come just before the question.
      if (this.late) resolve(false)
      this.onLate = (): void => resolve(false)
      answer.then(resolve, reject)
    })
  }

  /** Resolves once none of them runs any more. */
  async allStopped(): Promise<void> {
    await Promise.all(Array.from(this.#running.values(), ({ end }) => end))
  }
}
