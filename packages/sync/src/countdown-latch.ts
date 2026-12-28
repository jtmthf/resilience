import { AsyncSignal } from './async-signal.js'
import { checkInteger } from './check-integer.js'
import type { DisposalHook } from './host-types.js'
import type { WaitOptions } from './waiter.js'

/**
 * Lets callers wait until a fixed number of reports have arrived. It then stays
 * open, so callers that arrive late proceed at once. It cannot be reused.
 *
 * Waiting and reporting are independent. Any caller can report, and
 * interrupting a wait changes neither the count nor any other wait.
 *
 * Closing a latch that has yet to open rejects pending and future waits with a
 * `ClosedError`. The latch can be declared with `using`, which closes it at the
 * end of the block.
 */
// oxlint-disable-next-line typescript/no-unsafe-declaration-merging -- A computed method would not compile for consumers without the disposal declarations. The static block defines it.
export interface CountdownLatch extends DisposalHook {}

// oxlint-disable-next-line typescript/no-unsafe-declaration-merging -- See above.
export class CountdownLatch {
  readonly #opened = new AsyncSignal()
  #remaining: number
  #closed = false

  static {
    this.prototype[Symbol.dispose] = function dispose(this: CountdownLatch): void {
      this.close()
    }
  }

  /**
   * With a count of zero, the latch is open from the start.
   *
   * @throws {RangeError} if the count is negative or not a safe integer.
   */
  constructor(count: number) {
    checkInteger(count, { name: 'Count', min: 0, max: Number.MAX_SAFE_INTEGER })
    this.#remaining = count
    if (count === 0) this.#opened.set()
  }

  /** How many reports the latch still needs. Zero once it has opened. */
  get remaining(): number {
    return this.#remaining
  }

  /**
   * Reports one completion. The last one opens the latch and wakes every waiter.
   * Returns false, and changes nothing, if the latch has already opened or closed.
   */
  countDown(): boolean {
    if (this.#remaining === 0 || this.#closed) return false
    // Setting the signal can run abort listeners that use the latch, so the report counts first.
    this.#remaining--
    if (this.#remaining === 0) this.#opened.set()
    return true
  }

  /**
   * Fulfills once the latch opens. Rejects with the original reason if the wait
   * is interrupted first, or was before it started, and with a `ClosedError` if
   * the latch is closed.
   */
  wait(options?: WaitOptions): Promise<void> {
    return this.#opened.wait(options)
  }

  /**
   * Permanently rejects pending and future waits with a `ClosedError`. Has no
   * effect once the latch has opened. Repeated calls have no effect.
   */
  close(): void {
    if (this.#remaining === 0) return
    // Closing the signal can run abort listeners. They must not open a latch that is closing.
    this.#closed = true
    this.#opened.close()
  }
}
