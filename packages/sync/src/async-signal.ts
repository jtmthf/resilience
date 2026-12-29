import { ClosedError } from './errors.js'
import type { DisposalHook } from './host-types.js'
import { OperationStack } from './operation-stack.js'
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
  /** Listeners that run while waits end can use the signal, so every state change goes through here. */
  readonly #operations = new OperationStack<'set' | 'reset' | 'close'>((operation) => {
    if (operation === 'close') return this.#commit('closed')
    if (operation === 'set') return this.#autoReset ? this.#deliver() : this.#commit('set')
    if (this.#state === 'set') this.#state = 'unset'
    return true
  })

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
    this.#operations.run('set')
  }

  /** Makes later waits pend until the next {@link set}. Waiters already woken still proceed. */
  reset(): void {
    this.#operations.run('reset')
  }

  /**
   * Permanently rejects pending and future waits with a {@link ClosedError},
   * even if the signal was set. Repeated calls have no effect.
   */
  close(): void {
    this.#operations.run('close')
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
   * as it then is. Returns false if their operations must go first.
   */
  #deliver(): boolean {
    while (this.#waiters.size > 0) {
      const ticket = this.#oldestTicket
      const waiter = this.#waiters.get(ticket)
      if (waiter === undefined) {
        this.#oldestTicket++
        continue
      }
      const ended = waiter.catchUp()
      if (this.#operations.interrupted) return false
      if (ended) continue
      this.#waiters.delete(ticket)
      waiter.resolve(nothing)
      waiter.release()
      return true
    }
    // An operation that a listener requested can have closed the signal.
    if (this.#state !== 'closed') this.#state = 'set'
    return true
  }

  /**
   * Changes state and ends every wait, unless the signal is closed. Returns
   * false if operations that listeners requested must go first.
   */
  #commit(state: 'set' | 'closed'): boolean {
    for (const waiter of this.#waiters.values()) {
      waiter.catchUp()
      if (this.#operations.interrupted) return false
    }
    // An operation that a listener requested can have closed the signal.
    if (this.#state === 'closed') return true
    this.#state = state
    const waiters = this.#waiters
    if (waiters.size === 0) return true
    this.#waiters = new Map()
    const error = state === 'closed' ? new ClosedError() : undefined
    for (const waiter of waiters.values()) {
      if (error === undefined) waiter.resolve(nothing)
      else waiter.reject(error)
    }
    for (const waiter of waiters.values()) waiter.release()
    return true
  }
}
