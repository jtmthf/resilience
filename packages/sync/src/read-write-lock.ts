import { Semaphore, type AcquireOptions, type Permit, type WeightOptions } from './semaphore.js'
import type { WaitOptions } from './waiter.js'

const UNITS = Number.MAX_SAFE_INTEGER
/** One unit of far more than callers can use up, so only a writer makes a reader wait. */
const SHARED = { weight: 1 }
/** Every unit, so a writer shares the lock with nobody. */
const EXCLUSIVE = { weight: UNITS }

/**
 * Lets callers read shared state together or one caller change it alone.
 * Callers wait their turn in arrival order. Consecutive readers proceed
 * together, and a new reader waits behind any writer that is already waiting.
 *
 * A permit cannot change its mode. Waiting for one permit while holding another
 * is unsupported and can deadlock. To write after reading, release the read
 * permit, acquire a write permit and check again what was read.
 */
export class ReadWriteLock {
  readonly #semaphore = new Semaphore(UNITS)

  get closed(): boolean {
    return this.#semaphore.closed
  }

  /**
   * Calls the work with shared access held until it settles, and returns its
   * outcome. An interruption or closure prevents work that has yet to start. It
   * does not end work that has started, which keeps its access until it finishes.
   */
  read<T>(work: () => T, options?: WaitOptions): Promise<Awaited<T>> {
    return this.#semaphore.run(work, demand(SHARED, options))
  }

  /** Calls the work as {@link read} does, but with exclusive access. */
  write<T>(work: () => T, options?: WaitOptions): Promise<Awaited<T>> {
    return this.#semaphore.run(work, demand(EXCLUSIVE, options))
  }

  /**
   * Fulfills with a permit for shared access that the caller must release.
   * Rejects with the original reason if the wait is interrupted first, or was
   * before it started, and with a `ClosedError` if the lock is closed.
   *
   * The caller owns the permit once the promise fulfills, even if an
   * interruption follows before it resumes.
   */
  acquireRead(options?: WaitOptions): Promise<Permit> {
    return this.#semaphore.acquire(demand(SHARED, options))
  }

  /** Waits as {@link acquireRead} does, but for a permit for exclusive access. */
  acquireWrite(options?: WaitOptions): Promise<Permit> {
    return this.#semaphore.acquire(demand(EXCLUSIVE, options))
  }

  /**
   * Takes a permit for shared access at once, or returns undefined if a writer
   * holds the lock or anyone is waiting.
   *
   * @throws {ClosedError} if the lock is closed.
   */
  tryAcquireRead(): Permit | undefined {
    return this.#semaphore.tryAcquire(SHARED)
  }

  /**
   * Takes a permit for exclusive access at once, or returns undefined if anyone
   * holds the lock or is waiting.
   *
   * @throws {ClosedError} if the lock is closed.
   */
  tryAcquireWrite(): Permit | undefined {
    return this.#semaphore.tryAcquire(EXCLUSIVE)
  }

  /**
   * Permanently rejects waiting and future callers with a `ClosedError`.
   * Owners keep their permits. Repeated calls have no effect.
   */
  close(): void {
    this.#semaphore.close()
  }
}

/** Reads only what can interrupt the wait, so that a caller's options cannot change the weight. */
function demand(mode: Required<WeightOptions>, options: WaitOptions | undefined): AcquireOptions {
  if (!options) return mode
  return { signal: options.signal, scope: options.scope, weight: mode.weight }
}
