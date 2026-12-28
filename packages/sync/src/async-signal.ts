import { ClosedError } from './errors.js'
import type { DisposalHook } from './host-types.js'
import { interruptionOf, Waiter, type WaitOptions } from './waiter.js'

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
   *
   * @throws whatever the clock behind a waiter's scope throws when its deadline
   * is checked, before waking any waiter.
   */
  set(): void {
    if (this.#autoReset) this.#deliver()
    else this.#commit('set', (waiter) => waiter.resolve())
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
    let error: ClosedError | undefined
    this.#commit('closed', (waiter) => waiter.reject((error ??= new ClosedError())))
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
   * Gives the indication to the longest waiting caller, or remembers it if
   * nobody waits. Catching up removes a waiter whose interruption came first,
   * and its listeners can use this signal, so each turn starts from the queue
   * as it then is.
   */
  #deliver(): void {
    while (this.#waiters.size > 0) {
      const ticket = this.#oldestTicket
      const waiter = this.#waiters.get(ticket)
      if (waiter === undefined) {
        this.#oldestTicket++
      } else if (!waiter.catchUp()) {
        this.#waiters.delete(ticket)
        waiter.resolve()
        waiter.release()
        return
      }
    }
    // Catching up can run listeners that close the signal.
    if (this.#state !== 'closed') this.#state = 'set'
  }

  /** Changes state and ends every wait, unless the signal is closed. */
  #commit(state: 'set' | 'closed', end: (waiter: Waiter) => void): void {
    for (const waiter of this.#waiters.values()) waiter.catchUp()
    // Catching up can run listeners that close the signal.
    if (this.#state === 'closed') return
    this.#state = state
    const waiters = this.#waiters
    if (waiters.size === 0) return
    this.#waiters = new Map()
    for (const waiter of waiters.values()) end(waiter)
    for (const waiter of waiters.values()) waiter.release()
  }
}
