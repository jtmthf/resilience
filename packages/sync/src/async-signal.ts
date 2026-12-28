import { ClosedError } from './errors.js'
import type { DisposalHook } from './host-types.js'
import { interruptionOf, Waiter, type WaitOptions } from './waiter.js'

const ready = (): void => {}

/**
 * A remembered indication of readiness. It stays set until `reset()`, so
 * callers that arrive late proceed without polling.
 *
 * Closing rejects pending and future waits with a {@link ClosedError}. The
 * signal can be declared with `using`, which closes it at the end of the block.
 */
// oxlint-disable-next-line typescript/no-unsafe-declaration-merging -- A computed method would not compile for consumers without the disposal declarations. The static block defines it.
export interface AsyncSignal extends DisposalHook {}

// oxlint-disable-next-line typescript/no-unsafe-declaration-merging -- See above.
export class AsyncSignal {
  #state: 'unset' | 'set' | 'closed' = 'unset'
  #waiters = new Set<Waiter>()

  static {
    this.prototype[Symbol.dispose] = function dispose(this: AsyncSignal): void {
      this.close()
    }
  }

  /**
   * Wakes every waiter and lets later waits through until {@link reset}.
   * Repeated calls have no further effect, nor do calls after closing.
   */
  set(): void {
    this.#commit('set', (waiter) => waiter.resolve(ready))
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
   * {@link ClosedError} if the signal is closed.
   */
  wait(options?: WaitOptions): Promise<void> {
    try {
      const interruption = interruptionOf(options)
      if (interruption !== undefined) return Promise.reject(interruption.reason)
      if (this.#state === 'closed') return Promise.reject(new ClosedError())
      if (this.#state === 'set') return Promise.resolve()
      const waiter = new Waiter(options, (interrupted) => void this.#waiters.delete(interrupted))
      if (!waiter.ended) this.#waiters.add(waiter)
      return waiter.promise
    } catch (error) {
      // The sources are invalid or the clock behind the scope's deadline failed.
      return Promise.reject(error)
    }
  }

  /** Changes state and ends every wait, unless the signal is closed. */
  #commit(state: 'set' | 'closed', end: (waiter: Waiter) => void): void {
    for (const waiter of this.#waiters) waiter.catchUp()
    // Catching up can run listeners that close the signal.
    if (this.#state === 'closed') return
    this.#state = state
    const waiters = this.#waiters
    if (waiters.size === 0) return
    this.#waiters = new Set()
    for (const waiter of waiters) end(waiter)
    for (const waiter of waiters) waiter.release()
  }
}
