import { catchUp, closeTogether, Semaphore, whenIdle, type Permit } from './semaphore.js'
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
  /** A one-unit semaphore for each key in use. */
  readonly #active = new Map<K, Semaphore>()
  #closed = false

  /**
   * Keys that somebody holds or waits for. An abort listener that runs while a
   * call is being refused can also see the key of that call.
   */
  get size(): number {
    return this.#active.size
  }

  get closed(): boolean {
    return this.#closed
  }

  /**
   * Calls the work with the key held until it settles, and returns its outcome.
   * An interruption or closure prevents work that has yet to start. It does not
   * end work that has started, which keeps the key until it finishes.
   */
  // The key and the work play obviously different roles, and match `Mutex` otherwise.
  // oxlint-disable-next-line max-params
  runExclusive<T>(key: K, work: () => T, options?: WaitOptions): Promise<Awaited<T>> {
    const semaphore = this.#semaphoreFor(key)
    const outcome = semaphore.run(work, options)
    this.#forgetIfIdle(key, semaphore)
    return outcome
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
    const semaphore = this.#semaphoreFor(key)
    const permit = semaphore.acquire(options)
    this.#forgetIfIdle(key, semaphore)
    return permit
  }

  /**
   * Takes the permit for the key at once, or returns undefined if another caller
   * holds the key or is waiting for it.
   *
   * @throws {ClosedError} if the mutex is closed.
   */
  tryAcquire(key: K): Permit | undefined {
    return this.#semaphoreFor(key).tryAcquire()
  }

  /**
   * Permanently rejects waiting and future callers of every key with a
   * `ClosedError`. Owners keep their permits. Repeated calls have no effect.
   */
  close(): void {
    catchUp([...this.#active.values()])
    // Catching up can run listeners that close the mutex or use more keys.
    if (this.#closed) return
    this.#closed = true
    closeTogether([...this.#active.values()])
  }

  #semaphoreFor(key: K): Semaphore {
    const active = this.#active.get(key)
    if (active) return active
    const semaphore = new Semaphore(1)
    if (this.#closed) {
      // It refuses the caller by the usual rules, so the key need not be remembered.
      semaphore.close()
      return semaphore
    }
    this.#active.set(key, semaphore)
    // A semaphore in use is always the current one for its key, so this cannot forget another.
    whenIdle(semaphore, () => {
      this.#active.delete(key)
    })
    return semaphore
  }

  /**
   * Forgets a key whose caller was refused before it took or waited for anything.
   * Refusing it can run listeners that free the key and use it again, so another
   * semaphore can have replaced this one.
   */
  #forgetIfIdle(key: K, semaphore: Semaphore): void {
    if (semaphore.inUse > 0 || semaphore.pending > 0) return
    if (this.#active.get(key) === semaphore) this.#active.delete(key)
  }
}
