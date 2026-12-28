/**
 * A native promise whose authority to settle stays with the producer that
 * created it.
 *
 * The first call to `resolve` or `reject` commits the Deferred and returns
 * true; every later call returns false and changes nothing. Resolving with a
 * pending promise commits at once, even if that promise later rejects. The
 * adopted promise's outcome and original reason become this promise's.
 *
 * The controller is not thenable. Consumers await `promise`; the Deferred
 * has no cancellation, timer or disposal behavior, and rejections are
 * reported by the host like any other native promise.
 */
export class Deferred<T> {
  readonly #promise: Promise<T>
  readonly #resolve: (value: T | PromiseLike<T>) => void
  readonly #reject: (reason?: unknown) => void
  #resolved = false

  constructor() {
    const { promise, resolve, reject } = Promise.withResolvers<T>()
    this.#promise = promise
    this.#resolve = resolve
    this.#reject = reject
  }

  /** The native promise this controller settles. */
  get promise(): Promise<T> {
    return this.#promise
  }

  /** Whether the first `resolve` or `reject` has committed this Deferred. */
  get resolved(): boolean {
    return this.#resolved
  }

  /**
   * Commits the result with a value or by adopting a promise or thenable.
   * Returns true only for the first attempt to settle this Deferred.
   */
  resolve(value: T | PromiseLike<T>): boolean {
    if (this.#resolved) return false
    this.#resolved = true
    this.#resolve(value)
    return true
  }

  /**
   * Rejects with the original reason. Returns true only for the first attempt
   * to settle this Deferred.
   */
  reject(reason?: unknown): boolean {
    if (this.#resolved) return false
    this.#resolved = true
    this.#reject(reason)
    return true
  }
}
