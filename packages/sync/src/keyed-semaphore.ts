import { checkInteger } from './check-integer.js'
import {
  catchUp,
  closeTogether,
  Semaphore,
  whenReleased,
  type AcquireOptions,
  type Permit,
  type WeightOptions,
} from './semaphore.js'

/**
 * Limits how much work proceeds at once on each key, while callers of different
 * keys proceed independently. Every key has the same capacity. Callers of one key
 * whose weight does not fit wait their turn in arrival order. Keys are compared
 * as a Map compares them, so an object is equal only to itself.
 *
 * A key takes up memory only while somebody holds or waits for its capacity.
 */
export class KeyedSemaphore<K> {
  /** A semaphore for each key in use. */
  readonly #active = new Map<K, Semaphore>()
  readonly #capacity: number
  #closed = false

  /** @throws {RangeError} if the capacity is not a positive safe integer. */
  constructor(capacity: number) {
    checkInteger(capacity, { name: 'Capacity', min: 1, max: Number.MAX_SAFE_INTEGER })
    this.#capacity = capacity
  }

  /** Capacity that every key has. */
  get capacity(): number {
    return this.#capacity
  }

  /**
   * Keys whose capacity somebody holds or waits for. An abort listener that runs
   * while a call is being refused can also see the key of that call.
   */
  get size(): number {
    return this.#active.size
  }

  get closed(): boolean {
    return this.#closed
  }

  /**
   * Calls the work with the weight held on the key until it settles, and returns
   * its outcome. An interruption or closure rejects as in {@link acquire} and
   * prevents work that has yet to start. It does not end work that has started,
   * which keeps its capacity until it finishes.
   */
  // The key and the work play obviously different roles, and match `Semaphore` otherwise.
  // oxlint-disable-next-line max-params
  run<T>(key: K, work: () => T, options?: AcquireOptions): Promise<Awaited<T>> {
    const semaphore = this.#semaphoreFor(key)
    const outcome = semaphore.run(work, options)
    this.#forgetIfIdle(key, semaphore)
    return outcome
  }

  /**
   * Fulfills with a permit for the key that the caller must release. Rejects with
   * the original reason if the wait is interrupted first, or was before it
   * started, and with a `ClosedError` if the semaphore is closed.
   *
   * The caller owns the permit once the promise fulfills, even if an
   * interruption follows before it resumes.
   */
  acquire(key: K, options?: AcquireOptions): Promise<Permit> {
    const semaphore = this.#semaphoreFor(key)
    const permit = semaphore.acquire(options)
    this.#forgetIfIdle(key, semaphore)
    return permit
  }

  /**
   * Takes the weight on the key at once, or returns undefined if it does not fit
   * or anyone is waiting for the key.
   *
   * @throws {RangeError} if the weight could never fit.
   * @throws {ClosedError} if the semaphore is closed.
   */
  tryAcquire(key: K, options?: WeightOptions): Permit | undefined {
    const semaphore = this.#semaphoreFor(key)
    try {
      return semaphore.tryAcquire(options)
    } finally {
      this.#forgetIfIdle(key, semaphore)
    }
  }

  /**
   * Permanently rejects waiting and future callers of every key with a
   * `ClosedError`. Owners keep their permits. Repeated calls have no effect.
   */
  close(): void {
    if (this.#closed) return
    // Set first, because applying late interruptions can run listeners that use or close this.
    this.#closed = true
    catchUp([...this.#active.values()])
    // Catching up can run listeners that use or close this, which can change the active keys.
    closeTogether([...this.#active.values()])
  }

  #semaphoreFor(key: K): Semaphore {
    const active = this.#active.get(key)
    if (active) return active
    const semaphore = new Semaphore(this.#capacity)
    if (this.#closed) {
      // It refuses the caller by the usual rules, so the key need not be remembered.
      semaphore.close()
      return semaphore
    }
    this.#active.set(key, semaphore)
    // A semaphore in use is always the current one for its key, so this cannot forget another. Only an
    // option getter that itself takes and frees the key could break that.
    whenReleased(semaphore, () => {
      if (semaphore.inUse === 0 && semaphore.pending === 0) this.#active.delete(key)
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
