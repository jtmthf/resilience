import { createCancellationScope, type CancellationScope } from '@resiliencejs/cancellation'
import { Waiter, type WaitOptions } from './waiter.js'

/** What the shared work of a flight receives. It belongs to no single caller. */
export type FlightContext = Pick<CancellationScope, 'signal'>

/** One outstanding execution. It is the current flight of its key until its work finishes. */
interface Flight<K, T> {
  readonly key: K
  readonly scope: CancellationScope
  /** The callers still waiting. A set lets any of them leave in constant time. */
  readonly waiters: Set<Waiter<T>>
}

/**
 * Lets callers that need the same thing at the same time share one execution
 * per key. The first caller's work runs. Callers that arrive before it finishes
 * wait for its outcome, and their own work never runs. Different keys proceed
 * independently. Keys are compared as a Map compares them, so an object is
 * equal only to itself.
 *
 * Nothing is cached. A key is forgotten once its work succeeds or fails, and
 * the next caller starts again.
 *
 * Work that waits for its own key, directly or through other keys, is
 * unsupported and can deadlock. So is sharing something that only one caller
 * can own, such as a permit or a lease, because every caller gets the same one.
 */
export class Singleflight<K, T> {
  readonly #flights = new Map<K, Flight<K, T>>()

  /**
   * Joins the outstanding execution for the key, or calls the work at once if
   * there is none. Settles with the same result or error, by reference, for
   * every caller that shares it.
   *
   * An interruption rejects only this caller's wait, with its original reason.
   * The work continues, whoever started it, because the signal it receives
   * follows no caller. If the wait is interrupted before it starts, the work is
   * not called.
   */
  // The key and the work play obviously different roles, and match `KeyedMutex`.
  // oxlint-disable-next-line max-params
  run(
    key: K,
    work: (context: FlightContext) => T | PromiseLike<T>,
    options?: WaitOptions,
  ): Promise<T> {
    let joined: Flight<K, T> | undefined
    let waiter: Waiter<T>
    try {
      waiter = new Waiter<T>(options, () => {
        joined?.waiters.delete(waiter)
      })
    } catch (error) {
      // The clock behind the scope's deadline failed.
      return Promise.reject(error)
    }
    if (waiter.ended) return waiter.promise
    joined = this.#flights.get(key)
    if (joined) joined.waiters.add(waiter)
    else {
      joined = { key, scope: createCancellationScope(), waiters: new Set([waiter]) }
      this.#start(joined, work)
    }
    return waiter.promise
  }

  #start(flight: Flight<K, T>, work: (context: FlightContext) => T | PromiseLike<T>): void {
    const { key, scope } = flight
    // Reserve the key first, because the work can use it before it returns.
    this.#flights.set(key, flight)
    let outcome: Promise<T>
    try {
      // The scope itself would let the work cancel it while callers wait.
      const context: FlightContext = {
        get signal() {
          return scope.signal
        },
      }
      outcome = Promise.resolve(work(context))
    } catch (error) {
      outcome = Promise.reject(error)
    }
    outcome.then(
      (value) => this.#finish(flight, (waiter) => waiter.resolve(() => value)),
      (reason: unknown) => this.#finish(flight, (waiter) => waiter.reject(reason)),
    )
  }

  #finish({ key, scope, waiters }: Flight<K, T>, end: (waiter: Waiter<T>) => void): void {
    // Catching up can run listeners that use the key again. They must start a fresh flight.
    this.#flights.delete(key)
    for (const waiter of waiters) waiter.catchUp()
    for (const waiter of waiters) end(waiter)
    for (const waiter of waiters) waiter.release()
    scope.dispose()
  }
}
