import { Semaphore, type Permit } from './semaphore.js'
import type { WaitOptions } from './waiter.js'

/**
 * Lets one caller at a time work on shared state. Callers wait their turn in
 * arrival order. Acquiring it again while holding it is unsupported and can
 * deadlock, because the inner call waits for the outer one to finish.
 */
export class Mutex {
  readonly #semaphore = new Semaphore(1)

  get closed(): boolean {
    return this.#semaphore.closed
  }

  /**
   * Calls the work with exclusive access held until it settles, and returns its
   * outcome. An interruption or closure prevents work that has yet to start. It
   * does not end work that has started, which keeps its access until it finishes.
   */
  runExclusive<T>(work: () => T, options?: WaitOptions): Promise<Awaited<T>> {
    return this.#semaphore.run(work, options)
  }

  /**
   * Fulfills with a permit that the caller must release. Rejects with the
   * original reason if the wait is interrupted first, or was before it started,
   * and with a `ClosedError` if the mutex is closed.
   *
   * The caller owns the permit once the promise fulfills, even if an
   * interruption follows before it resumes.
   */
  acquire(options?: WaitOptions): Promise<Permit> {
    return this.#semaphore.acquire(options)
  }

  /**
   * Takes the permit at once, or returns undefined if another caller holds it or
   * is waiting.
   *
   * @throws {ClosedError} if the mutex is closed.
   */
  tryAcquire(): Permit | undefined {
    return this.#semaphore.tryAcquire()
  }

  /**
   * Permanently rejects waiting and future callers with a `ClosedError`.
   * The owner keeps its permit. Repeated calls have no effect.
   */
  close(): void {
    this.#semaphore.close()
  }
}
