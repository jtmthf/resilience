import { ClosedError } from './errors.js'
import type { DisposalHook } from './host-types.js'
import { interruptionOf, nothing, Waiter, type WaitOptions } from './waiter.js'

export interface AsyncSignalOptions {
  /** Whether each {@link AsyncSignal.set} lets only one wait through. Defaults to false. */
  readonly autoReset?: boolean | undefined
}

/**
 * A remembered indication of readiness. It stays set until `reset()`, so
 * callers that arrive late proceed without polling.
 *
 * With `autoReset`, one wait consumes the indication. `set()` wakes only the
 * longest waiting caller, or stays set for the next wait if there is none.
 *
 * Closing rejects pending and future waits with a {@link ClosedError}. The
 * signal can be declared with `using`, which closes it at the end of the block.
 */
// oxlint-disable-next-line typescript/no-unsafe-declaration-merging -- A computed method would not compile for consumers without the disposal declarations. The static block defines it.
export interface AsyncSignal extends DisposalHook {}

// oxlint-disable-next-line typescript/no-unsafe-declaration-merging -- See above.
export class AsyncSignal {
  #state: 'unset' | 'set' | 'closed' = 'unset'
  /** Pending waits by ticket, in arrival order. */
  #waiters = new Map<number, Waiter>()
  #nextTicket = 0
  /** No earlier ticket is waiting. Finding the first key again would rescan deleted ones in V8. */
  #oldestTicket = 0
  readonly #autoReset: boolean
  /**
   * A pass that ends waits. Only the pass runs an ending step: a `set()` or
   * `close()` from the listener of a waiter it catches up joins the pass
   * instead of ending the remaining waits again, once per overdue waiter.
   */
  #ending = false
  /** Indications that listeners requested from the pass in progress, which it still delivers. */
  #indications = 0

  static {
    this.prototype[Symbol.dispose] = function dispose(this: AsyncSignal): void {
      this.close()
    }
  }

  constructor(options: AsyncSignalOptions = {}) {
    const { autoReset = false } = options
    if (typeof autoReset !== 'boolean') throw new TypeError('Expected autoReset to be a boolean')
    this.#autoReset = autoReset
  }

  /**
   * Wakes every waiter and lets later waits through until {@link reset}. With
   * `autoReset`, wakes the longest waiting caller or lets one later wait
   * through. Has no effect while the signal is already set or once it is closed.
   */
  set(): void {
    if (this.#state === 'closed') return
    if (this.#ending) {
      // The pass in progress reaches the same waiters. A reentrant call adds the
      // indication it carries, or nothing when every waiter is woken anyway.
      if (this.#autoReset) this.#indications++
      return
    }
    this.#ending = true
    try {
      if (this.#autoReset) this.#deliverIndications(1)
      else this.#wakeEveryWaiter()
    } finally {
      this.#ending = false
    }
  }

  /** Makes later waits pend until the next {@link set}. Waiters already woken still proceed. */
  reset(): void {
    if (this.#state === 'set') this.#state = 'unset'
  }

  /**
   * Permanently rejects pending and future waits with a {@link ClosedError},
   * even if the signal was set. Repeated calls have no effect.
   */
  close(): void {
    if (this.#state === 'closed') return
    if (this.#ending) {
      // The pass in progress ends the remaining waits, with this closure instead of a wake.
      this.#state = 'closed'
      return
    }
    this.#ending = true
    try {
      this.#catchUpWaiters()
      // A set that the listener of an overdue waiter made still delivers its indication.
      if (this.#autoReset) this.#deliverIndications(0)
      this.#state = 'closed'
      this.#endAsClosed()
    } finally {
      this.#ending = false
    }
  }

  /**
   * Fulfills once the signal is set. Rejects with the original reason if the
   * wait is interrupted first, or was before it started, and with a
   * {@link ClosedError} if the signal is closed. With `autoReset`, only a wait
   * that fulfills consumes the indication, and interrupting it later cannot
   * give the indication back.
   */
  wait(options?: WaitOptions): Promise<void> {
    try {
      const interruption = interruptionOf(options)
      if (interruption !== undefined) return Promise.reject(interruption.reason)
      if (this.#state === 'closed') return Promise.reject(new ClosedError())
      if (this.#state === 'set') {
        if (this.#autoReset) this.#state = 'unset'
        return Promise.resolve()
      }
      const ticket = this.#nextTicket++
      const waiter = new Waiter(options, () => void this.#waiters.delete(ticket))
      if (!waiter.ended) this.#waiters.set(ticket, waiter)
      return waiter.promise
    } catch (error) {
      // The sources are invalid or the clock behind the scope's deadline failed.
      return Promise.reject(error)
    }
  }

  /**
   * Delivers `count` indications, and any that listeners request along the way,
   * to the longest waiting callers that survive their late interruptions.
   * Catching up removes a waiter whose interruption came first, and its
   * listeners can use this signal, so each delivery starts from the queue as it
   * then is. Indications that nobody is left to take collapse into one that the
   * next wait takes.
   */
  #deliverIndications(count: number): void {
    let indications = count
    for (;;) {
      // A set that a listener requested joins this pass instead of nesting another one.
      indications += this.#indications
      this.#indications = 0
      if (this.#isClosed()) {
        this.#endAsClosed()
        return
      }
      if (indications <= 0) return
      let found: Waiter | undefined
      while (this.#waiters.size > 0) {
        const waiter = this.#waiters.get(this.#oldestTicket)
        if (waiter === undefined) {
          this.#oldestTicket++
        } else if (!waiter.catchUp()) {
          found = waiter
          break
        }
      }
      if (found === undefined) {
        // Nobody is left to wake, so however many indications were requested, one is remembered.
        if (!this.#isClosed()) this.#state = 'set'
        // A request that a listener made while nobody waits collapses into the same
        // remembered indication, so it must not survive into a later pass.
        if (this.#indications === 0) return
        continue
      }
      // Catching up can run listeners that close the signal.
      if (this.#isClosed()) {
        this.#endAsClosed()
        return
      }
      this.#waiters.delete(this.#oldestTicket)
      found.resolve(nothing)
      found.release()
      indications--
    }
  }

  /**
   * Whether the signal is closed. Read through a method because a listener that
   * catching up runs can close it between two reads of the field.
   */
  #isClosed(): boolean {
    return this.#state === 'closed'
  }

  /** Catches every waiter up and wakes the rest, unless a listener closed the signal. */
  #wakeEveryWaiter(): void {
    this.#catchUpWaiters()
    // Catching up can run listeners that close the signal.
    if (this.#state === 'closed') {
      this.#endAsClosed()
      return
    }
    this.#state = 'set'
    this.#endRemaining((waiter) => waiter.resolve(nothing))
  }

  /** Applies the late interruption of every waiter. Listeners that run can use or close the signal. */
  #catchUpWaiters(): void {
    for (const waiter of this.#waiters.values()) waiter.catchUp()
  }

  /** Applies the late interruptions that remain, then rejects every wait left with a closure. */
  #endAsClosed(): void {
    this.#catchUpWaiters()
    let error: ClosedError | undefined
    this.#endRemaining((waiter) => waiter.reject((error ??= new ClosedError())))
  }

  /** Ends every wait that a catch-up pass has left, then stops following each interruption. */
  #endRemaining(end: (waiter: Waiter) => void): void {
    const waiters = this.#waiters
    if (waiters.size === 0) return
    this.#waiters = new Map()
    for (const waiter of waiters.values()) end(waiter)
    for (const waiter of waiters.values()) waiter.release()
  }
}
