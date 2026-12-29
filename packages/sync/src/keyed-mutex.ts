import { KeyedSemaphore } from './keyed-semaphore.js'
import type { Permit } from './semaphore.js'
import type { WaitOptions } from './waiter.js'

/**
 * Lets one caller at a time work on each key, while callers of different keys
 * proceed independently. Callers of one key wait their turn in arrival order.
 * Keys are compared as a Map compares them, so an object is equal only to itself.
 *
 * A key takes up memory only while somebody holds it or waits for it.
 *
 * Acquiring a key again while holding it is unsupported and can deadlock. So can
 * holding one key while waiting for another, unless every caller takes its keys
 * in the same order.
 */
export class KeyedMutex<K> {
  readonly #semaphore = new KeyedSemaphore<K>(1)

  /**
   * Keys that somebody holds or waits for. An abort listener that runs while a
   * call is being refused can also see the key of that call.
   */
  get size(): number {
    return this.#semaphore.size
  }

  get closed(): boolean {
    return this.#semaphore.closed
  }

  /**
   * Calls the work with the key held until it settles, and returns its outcome.
   * An interruption or closure prevents work that has yet to start. It does not
   * end work that has started, which keeps the key until it finishes.
   */
  // The key and the work play obviously different roles, and match `Mutex` otherwise.
  // oxlint-disable-next-line max-params
  runExclusive<T>(key: K, work: () => T, options?: WaitOptions): Promise<Awaited<T>> {
    return this.#semaphore.run(key, work, options)
  }

  /**
   * Fulfills with a permit for the key that the caller must release. Rejects with
   * the original reason if the wait is interrupted first, or was before it
   * started, and with a `ClosedError` if the mutex is closed.
   *
   * The caller owns the permit once the promise fulfills, even if an
   * interruption follows before it resumes.
   */
  acquire(key: K, options?: WaitOptions): Promise<Permit> {
    return this.#semaphore.acquire(key, options)
  }

  /**
   * Takes the permit for the key at once, or returns undefined if another caller
   * holds the key or is waiting for it.
   *
   * @throws {ClosedError} if the mutex is closed.
   */
  tryAcquire(key: K): Permit | undefined {
    return this.#semaphore.tryAcquire(key)
  }

  /**
   * Permanently rejects waiting and future callers of every key with a
   * `ClosedError`. Owners keep their permits. Repeated calls have no effect.
   */
  close(): void {
    this.#semaphore.close()
  }
}
