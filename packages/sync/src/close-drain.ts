import { interruptionOf, nothing, Waiter, type WaitOptions } from './waiter.js'

interface Rejection {
  readonly reason: unknown
}

/** One failure unchanged, or several distinct ones as an AggregateError. */
function combine(reasons: readonly unknown[]): Rejection {
  const distinct = [...new Set(reasons)]
  return {
    reason:
      distinct.length === 1
        ? distinct[0]
        : new AggregateError(distinct, 'Several lifecycle operations in the pool failed'),
  }
}

/**
 * Tracks one pool closure from start to drain. Interruption ends only the individual wait that
 * supplied the signal or scope; the drain itself runs until the pool completes it.
 */
export class CloseDrain {
  readonly #promise: Promise<void>
  readonly #resolve: () => void
  readonly #reject: (reason: unknown) => void
  #settled = false
  #failures: unknown[] | undefined
  #waiters: Set<Waiter> | undefined

  constructor() {
    const { promise, resolve, reject } = Promise.withResolvers<void>()
    this.#promise = promise
    this.#resolve = resolve
    this.#reject = reject
  }

  get settled(): boolean {
    return this.#settled
  }

  /** Records a failure from work outstanding during shutdown. */
  fail(error: unknown): void {
    const failures = (this.#failures ??= [])
    failures.push(error)
  }

  /** Settles the shared close and every close wait that has not already been interrupted. */
  complete(): void {
    if (this.#settled) return
    this.#settled = true
    const failures = this.#failures
    const rejection =
      failures === undefined || failures.length === 0 ? undefined : combine(failures)
    this.#failures = undefined
    if (rejection === undefined) this.#resolve()
    else this.#reject(rejection.reason)
    const waiters = this.#waiters
    if (waiters === undefined) return
    this.#waiters = undefined
    const pending = [...waiters]
    for (const waiter of pending) waiter.catchUp()
    for (const waiter of pending) {
      if (rejection === undefined) waiter.resolve(nothing)
      else waiter.reject(rejection.reason)
    }
    for (const waiter of pending) waiter.release()
  }

  /** Waits for completion, with an optional interruption that affects only this wait. */
  wait(options?: WaitOptions): Promise<void> {
    if (options === undefined) return this.#promise
    try {
      const { signal, scope } = options
      if (signal === undefined && scope === undefined) return this.#promise
      const interruption = interruptionOf(options)
      if (interruption !== undefined)
        return this.#observeShared(Promise.reject(interruption.reason))
    } catch (error) {
      return this.#observeShared(Promise.reject(error))
    }
    if (this.#settled) return this.#promise
    const waiters = (this.#waiters ??= new Set<Waiter>())
    let waiter: Waiter | undefined = undefined
    waiter = new Waiter(options, () => {
      if (waiter !== undefined) waiters.delete(waiter)
    })
    if (!waiter.ended) waiters.add(waiter)
    return this.#observeShared(waiter.promise)
  }

  /**
   * Returns a wait's own promise. Its caller never sees the shared one, so the shared rejection is
   * observed here. If every close is a plain one that nobody handles, the host still reports the
   * failure as unhandled.
   */
  #observeShared(wait: Promise<void>): Promise<void> {
    void this.#promise.catch(() => {})
    return wait
  }
}
