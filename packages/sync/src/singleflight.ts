import {
  CancellationError,
  createCancellationScope,
  type CancellationScope,
} from '@resiliencejs/cancellation'
import { cancelLazily } from '@resiliencejs/cancellation/internal'
import { ClosedError } from './errors.js'
import type { AsyncDisposalHook } from './host-types.js'
import { interruptionOf, Waiter, type WaitOptions } from './waiter.js'

/** What the shared work of a flight receives. It belongs to no single caller. */
export type FlightContext = Pick<CancellationScope, 'signal'>

type Work<T> = (context: FlightContext) => T | PromiseLike<T>

/** Where one caller is waiting, or that its wait has ended. */
type Placement<K, T> =
  | { readonly kind: 'none' }
  | { readonly kind: 'joined'; readonly flight: Flight<K, T> }
  | {
      readonly kind: 'queued'
      readonly flight: Flight<K, T>
      readonly work: Work<T>
    }

// Shared, because every call and flight passes through these states.
const nowhere = { kind: 'none' } as const
const finished = { kind: 'finished' } as const

/** The scope of one flight, created on first use because most work never reads its signal. */
class FlightScope {
  #scope: CancellationScope | undefined
  #isDisposed = false

  get signal(): FlightContext['signal'] {
    if (this.#scope === undefined) {
      this.#scope = createCancellationScope()
      if (this.#isDisposed) this.#scope.dispose()
    }
    return this.#scope.signal
  }

  cancel(): void {
    if (this.#isDisposed) return
    this.#scope ??= createCancellationScope()
    cancelLazily(this.#scope, () => new CancellationError())
  }

  dispose(): void {
    this.#isDisposed = true
    this.#scope?.dispose()
  }
}

/**
 * What the work sees of its scope, which itself would let the work cancel it while callers wait.
 *
 * A class rather than an object literal, because the getters of a literal, with all that they
 * captured, stay in memory until V8 runs a full collection. That would keep every finished
 * flight until then.
 */
class ScopeView implements FlightContext {
  readonly #scope: FlightScope

  constructor(scope: FlightScope) {
    this.#scope = scope
  }

  get signal(): FlightContext['signal'] {
    return this.#scope.signal
  }
}

interface Call<K, T> {
  readonly waiter: Waiter<T>
  placement: Placement<K, T>
}

/** One outstanding execution. Its state decides who may still wait for it. */
type FlightState<K, T> =
  | { readonly kind: 'active'; readonly calls: Set<Call<K, T>> }
  | { readonly kind: 'abandoned'; readonly queued: Set<Call<K, T>> }
  | { readonly kind: 'closed' }
  | { readonly kind: 'finished' }

interface Flight<K, T> {
  readonly key: K
  readonly scope: FlightScope
  state: FlightState<K, T>
}

/** A close in progress, or a completed one that repeated calls share. */
interface Closing {
  readonly promise: Promise<void>
  readonly resolve: () => void
}

/**
 * Lets callers that need the same thing at the same time share one execution
 * per key. The first caller's work runs. Callers that arrive while it is
 * active wait for its outcome, and their own work never runs. Different keys
 * proceed independently. Keys are compared as a Map compares them, so an object
 * is equal only to itself.
 *
 * Nothing is cached. A key is forgotten once its work finishes, and the next
 * caller starts again. If every caller leaves, the work's signal aborts but the
 * key stays reserved until the work finishes. Later callers wait for a fresh
 * execution and never receive the abandoned result, error or cancellation.
 *
 * Work that waits for its own key, directly or through other keys, is
 * unsupported and can deadlock. So is sharing something that only one caller
 * can own, such as a permit or a lease, because every caller gets the same one.
 */
// The static block installs the disposal hook even for consumers without its declarations.
/* oxlint-disable typescript/no-unsafe-declaration-merging */
// oxlint-disable-next-line no-unused-vars -- must match the class type parameters
export interface Singleflight<K, T> extends AsyncDisposalHook {}
export class Singleflight<K, T> {
  /* oxlint-enable typescript/no-unsafe-declaration-merging */
  readonly #flights = new Map<K, Flight<K, T>>()
  #pending = 0
  #closing: Closing | undefined

  static {
    if (typeof Symbol.asyncDispose === 'symbol') {
      Object.defineProperty(this.prototype, Symbol.asyncDispose, {
        value(this: Singleflight<unknown, unknown>): Promise<void> {
          return this.close()
        },
        configurable: true,
        writable: true,
      })
    }
  }

  /**
   * Keys that still have an outstanding work execution, including one whose
   * callers have all left. A key is forgotten when its work finishes.
   */
  get size(): number {
    return this.#flights.size
  }

  /** Callers waiting for an outcome, including those queued behind abandoned work. */
  get pending(): number {
    return this.#pending
  }

  get closed(): boolean {
    return this.#closing !== undefined
  }

  /**
   * Joins the outstanding execution for the key, or calls the work at once if
   * there is none. Settles with the same result or error, by reference, for
   * every caller that shares it.
   *
   * An interruption rejects only this caller's wait, with its original reason.
   * The work continues while any caller still waits. When the last caller
   * leaves, its signal aborts, but the key stays reserved until the work
   * finishes. Callers that arrive meanwhile wait for a fresh execution after
   * the abandoned one finishes. If the wait is interrupted before it starts,
   * the work is not called.
   */
  // The key and the work play obviously different roles, and match `KeyedMutex`.
  // oxlint-disable-next-line max-params
  run(
    key: K,
    work: (context: FlightContext) => T | PromiseLike<T>,
    options?: WaitOptions,
  ): Promise<T> {
    try {
      const interruption = interruptionOf(options)
      if (interruption !== undefined) return Promise.reject(interruption.reason)
    } catch (error) {
      return Promise.reject(error)
    }
    if (this.#isClosed()) return Promise.reject(new ClosedError())
    let call: Call<K, T> | undefined = undefined
    let waiter: Waiter<T>
    try {
      waiter = new Waiter<T>(options, () => {
        if (call !== undefined) this.#leave(call)
      })
    } catch (error) {
      return Promise.reject(error)
    }
    if (waiter.ended) return waiter.promise
    if (this.#isClosed()) {
      waiter.reject(new ClosedError())
      waiter.release()
      return waiter.promise
    }
    call = { waiter, placement: nowhere }
    const flight = this.#flights.get(key)
    if (flight === undefined) {
      this.#start({ key, call, work })
    } else if (flight.state.kind === 'abandoned') {
      flight.state.queued.add(call)
      call.placement = { kind: 'queued', flight, work }
      this.#pending++
    } else if (flight.state.kind === 'active') {
      flight.state.calls.add(call)
      call.placement = { kind: 'joined', flight }
      this.#pending++
    } else {
      // An option getter closed the flight after the checks above.
      waiter.reject(new ClosedError())
      waiter.release()
    }
    return waiter.promise
  }

  /**
   * Permanently rejects new and waiting callers with a {@link ClosedError},
   * requests cancellation of active work and waits for every outstanding work
   * execution to finish. Repeated calls return the same completion promise.
   */
  close(): Promise<void> {
    if (this.#closing !== undefined) return this.#closing.promise
    const { promise, resolve } = Promise.withResolvers<void>()
    this.#closing = { promise, resolve }
    const flights = [...this.#flights.values()]
    const calls = this.#closeFlights(flights)
    for (const call of calls) call.waiter.catchUp()
    if (calls.length > 0) {
      const error = new ClosedError()
      for (const call of calls) this.#endCall(call, (waiter) => waiter.reject(error))
      for (const call of calls) call.waiter.release()
    }
    for (const flight of flights) flight.scope.cancel()
    this.#checkDrain()
    return promise
  }

  #start({
    key,
    call,
    work,
  }: {
    readonly key: K
    readonly call: Call<K, T>
    readonly work: Work<T>
  }): void {
    const calls = new Set<Call<K, T>>([call])
    const flight: Flight<K, T> = {
      key,
      scope: new FlightScope(),
      state: { kind: 'active', calls },
    }
    this.#flights.set(key, flight)
    call.placement = { kind: 'joined', flight }
    this.#pending++
    this.#invoke(flight, work)
  }

  #invoke(flight: Flight<K, T>, work: Work<T>): void {
    let outcome: Promise<T>
    try {
      outcome = Promise.resolve(work(new ScopeView(flight.scope)))
    } catch (error) {
      outcome = Promise.reject(error)
    }
    outcome.then(
      (value) => this.#finish(flight, (waiter) => waiter.resolve(() => value)),
      (reason: unknown) => this.#finish(flight, (waiter) => waiter.reject(reason)),
    )
  }

  #leave(call: Call<K, T>): void {
    const placement = call.placement
    if (placement.kind === 'none') return
    call.placement = nowhere
    this.#pending--
    const { flight } = placement
    const state = flight.state
    if (placement.kind === 'joined') {
      if (state.kind !== 'active') return
      state.calls.delete(call)
      if (state.calls.size > 0 || this.#flights.get(flight.key) !== flight) return
      flight.state = { kind: 'abandoned', queued: new Set() }
      flight.scope.cancel()
    } else if (state.kind === 'abandoned') {
      state.queued.delete(call)
    }
  }

  #endCall(call: Call<K, T>, end: (waiter: Waiter<T>) => void): void {
    if (call.placement.kind === 'none') return
    call.placement = nowhere
    this.#pending--
    end(call.waiter)
  }

  #isClosed(): boolean {
    return this.#closing !== undefined
  }

  #isAbandoned(flight: Flight<K, T>): boolean {
    return flight.state.kind === 'abandoned'
  }

  #closeFlights(flights: readonly Flight<K, T>[]): Call<K, T>[] {
    const calls: Call<K, T>[] = []
    for (const flight of flights) {
      const state = flight.state
      if (state.kind === 'active') {
        for (const call of state.calls) calls.push(call)
      } else if (state.kind === 'abandoned') {
        for (const call of state.queued) calls.push(call)
      }
      flight.state = { kind: 'closed' }
    }
    return calls
  }

  #finish(flight: Flight<K, T>, end: (waiter: Waiter<T>) => void): void {
    const state = flight.state
    if (state.kind === 'closed') {
      this.#retire(flight)
      return
    }
    if (state.kind === 'finished') return
    if (state.kind === 'active') {
      this.#finishActive(flight, end)
      return
    }
    this.#finishAbandoned(flight)
  }

  #finishActive(flight: Flight<K, T>, end: (waiter: Waiter<T>) => void): void {
    const state = flight.state
    if (state.kind !== 'active') return
    const calls = state.calls
    flight.state = finished
    // Catching up can run listeners that use the key again. They must start a fresh flight.
    if (this.#flights.get(flight.key) === flight) this.#flights.delete(flight.key)
    for (const call of calls) call.waiter.catchUp()
    this.#serve(calls, end)
    for (const call of calls) call.waiter.release()
    flight.scope.dispose()
    this.#checkDrain()
  }

  #serve(calls: ReadonlySet<Call<K, T>>, end: (waiter: Waiter<T>) => void): void {
    if (this.#isClosed()) {
      const error = new ClosedError()
      for (const call of calls) this.#endCall(call, (waiter) => waiter.reject(error))
    } else {
      for (const call of calls) this.#endCall(call, end)
    }
  }

  #finishAbandoned(flight: Flight<K, T>): void {
    if (this.#flights.get(flight.key) !== flight) {
      this.#retire(flight)
      return
    }
    if (flight.state.kind === 'abandoned') {
      const queued = flight.state.queued
      for (const call of queued) {
        if (!this.#isAbandoned(flight)) break
        call.waiter.catchUp()
      }
    }
    const after = flight.state
    if (after.kind !== 'abandoned') {
      this.#retire(flight)
      return
    }
    const survivors = [...after.queued]
    if (survivors.length === 0) {
      this.#retire(flight)
      return
    }
    this.#replaceAbandoned(flight, survivors)
  }

  #replaceAbandoned(flight: Flight<K, T>, survivors: readonly Call<K, T>[]): void {
    const first = survivors[0]
    if (first?.placement.kind !== 'queued') {
      this.#retire(flight)
      return
    }
    const work = first.placement.work
    const calls = new Set<Call<K, T>>()
    const next: Flight<K, T> = {
      key: flight.key,
      scope: new FlightScope(),
      state: { kind: 'active', calls },
    }
    flight.state = finished
    for (const call of survivors) {
      calls.add(call)
      call.placement = { kind: 'joined', flight: next }
    }
    this.#flights.set(flight.key, next)
    flight.scope.dispose()
    this.#invoke(next, work)
  }

  #retire(flight: Flight<K, T>): void {
    if (this.#flights.get(flight.key) === flight) this.#flights.delete(flight.key)
    flight.state = finished
    flight.scope.dispose()
    this.#checkDrain()
  }

  #checkDrain(): void {
    const closing = this.#closing
    if (closing === undefined || this.#flights.size !== 0) return
    closing.resolve()
  }
}
