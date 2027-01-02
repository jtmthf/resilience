import { checkInteger } from './check-integer.js'
import { ClosedError } from './errors.js'
import type { DisposalHook } from './host-types.js'
import { LinkedQueue, type Linked } from './linked-queue.js'
import { interruptionOf, Waiter, type WaitOptions } from './waiter.js'

const issuer = Symbol()
let issue: (restore: (weight: number) => void, weight: number) => Permit

// The static block installs this hook on the prototype before any permit can be issued.
/* oxlint-disable typescript/no-unsafe-declaration-merging */
export interface Permit extends DisposalHook {}

/** Ownership of a share of semaphore capacity, returned as a whole on release. */
export class Permit {
  /* oxlint-enable typescript/no-unsafe-declaration-merging */
  #restore: ((weight: number) => void) | undefined
  #weight = 0

  private constructor(key: symbol) {
    if (key !== issuer) throw new TypeError('Only a semaphore can issue a permit')
  }

  static {
    if ('dispose' in Symbol && typeof Symbol.dispose === 'symbol') {
      Object.defineProperty(Permit.prototype, Symbol.dispose, {
        configurable: true,
        writable: true,
        value(this: Permit): void {
          this.release()
        },
      })
    }
    issue = (restore, weight): Permit => {
      const permit = new Permit(issuer)
      permit.#restore = restore
      permit.#weight = weight
      return permit
    }
  }

  get released(): boolean {
    return this.#restore === undefined
  }

  release(): boolean {
    const restore = this.#restore
    if (!restore) return false
    this.#restore = undefined
    restore(this.#weight)
    return true
  }
}

export interface SemaphoreOptions {
  /**
   * The largest capacity that {@link Semaphore.resize} can set and the largest
   * weight that a caller can request. A positive safe integer. Defaults to the
   * initial capacity and is required if that is zero.
   */
  readonly maxCapacity?: number | undefined
}

/** How much capacity to take. */
export interface WeightOptions {
  /** A positive safe integer no greater than the maximum capacity. Defaults to 1. */
  readonly weight?: number | undefined
}

/** How much capacity to wait for and what can interrupt the wait. */
export interface AcquireOptions extends WaitOptions, WeightOptions {}

/** A caller whose acquisition is pending. */
interface Request extends Linked<Request> {
  readonly waiter: Pick<Waiter<never>, 'catchUp' | 'reject' | 'release'>
  /** Ends the wait by giving the caller ownership. */
  readonly fulfill: (permit: Permit) => void
  readonly weight: number
  /** Whether the weight is reserved for the caller. An interruption or closure returns it. */
  granted: boolean
}

const settled = Promise.resolve()

let watch: (semaphore: Semaphore, onIdle: () => void) => void
let requestsOf: (semaphore: Semaphore) => readonly Request[]
let end: (semaphore: Semaphore) => readonly Request[]
let take: (semaphore: Semaphore, weight: number) => Permit | undefined
let watchReleases: (semaphore: Semaphore, onRelease: () => void) => void

// The next two functions are internals for a primitive that decides itself who comes next.

/** Does what `tryAcquire({ weight })` does, for a weight that is known to be valid. */
export function claim(semaphore: Semaphore, weight: number): Permit | undefined {
  return take(semaphore, weight)
}

/** Calls back in the turn of each release, after the capacity is back. */
export function whenReleased(semaphore: Semaphore, onRelease: () => void): void {
  watchReleases(semaphore, onRelease)
}

// The package does not export the next three functions. They let one primitive manage many semaphores.

/** Calls back in the turn that leaves the semaphore without an owner, reservation or waiter. */
export function whenIdle(semaphore: Semaphore, onIdle: () => void): void {
  watch(semaphore, onIdle)
}

/**
 * Applies late interruptions to every waiting caller. This can run listeners that
 * use or close the semaphores, so a caller must already have recorded whatever
 * closure it applies before it calls this.
 */
export function catchUp(semaphores: readonly Semaphore[]): void {
  for (const semaphore of semaphores) {
    for (const { waiter } of requestsOf(semaphore)) waiter.catchUp()
  }
}

/** Closes the semaphores as one step, before any listener can run. */
export function closeTogether(semaphores: readonly Semaphore[]): void {
  const requests = semaphores.flatMap(end)
  if (requests.length === 0) return
  const error = new ClosedError()
  for (const { waiter } of requests) waiter.reject(error)
  for (const { waiter } of requests) waiter.release()
}

/** Holds a permit until the work settles. Work that throws synchronously rejects. */
async function hold<T>(permit: Permit, work: () => T): Promise<Awaited<T>> {
  try {
    return await work()
  } finally {
    permit.release()
  }
}

/**
 * Limits how much work proceeds at once. Callers whose weight does not fit wait
 * their turn in arrival order, and nobody can take capacity ahead of them.
 */
export class Semaphore {
  readonly #maxCapacity: number
  #capacity: number
  #inUse = 0
  #pending = 0
  #closed = false
  // Both queues are created on contention. The first waiting caller never fits in what is available.
  #waiting: LinkedQueue<Request> | undefined
  #granted: LinkedQueue<Request> | undefined
  #onIdle: (() => void) | undefined
  #onRelease: (() => void) | undefined

  static {
    watch = (semaphore, onIdle): void => {
      semaphore.#onIdle = onIdle
    }
    requestsOf = (semaphore): readonly Request[] => semaphore.#requests()
    end = (semaphore): readonly Request[] => semaphore.#end()
    take = (semaphore, weight): Permit | undefined => semaphore.#claim(weight)
    watchReleases = (semaphore, onRelease): void => {
      semaphore.#onRelease = onRelease
    }
  }

  constructor(capacity: number, options?: SemaphoreOptions) {
    const maxCapacity = options?.maxCapacity
    if (maxCapacity === undefined) {
      if (capacity === 0) throw new RangeError('A capacity of 0 requires maxCapacity')
      checkInteger(capacity, { name: 'Capacity', min: 1, max: Number.MAX_SAFE_INTEGER })
    } else {
      checkInteger(maxCapacity, { name: 'Maximum capacity', min: 1, max: Number.MAX_SAFE_INTEGER })
      checkInteger(capacity, { name: 'Capacity', min: 0, max: maxCapacity })
    }
    this.#maxCapacity = maxCapacity ?? capacity
    this.#capacity = capacity
  }

  get capacity(): number {
    return this.#capacity
  }

  /** Capacity that is not in use. Zero while owners hold more than a reduced capacity. */
  get available(): number {
    return Math.max(0, this.#capacity - this.#inUse)
  }

  /** Weight held by owners or reserved for callers about to become owners. */
  get inUse(): number {
    return this.#inUse
  }

  /** Callers that have yet to become owners, including those with capacity reserved. */
  get pending(): number {
    return this.#pending
  }

  get closed(): boolean {
    return this.#closed
  }

  /**
   * Takes the weight at once, or returns undefined if it does not fit or anyone
   * is waiting.
   *
   * @throws {RangeError} if the weight could never fit.
   * @throws {ClosedError} if the semaphore is closed.
   */
  tryAcquire(options?: WeightOptions): Permit | undefined {
    return this.#claim(this.#weightOf(options))
  }

  /**
   * Fulfills with a permit that the caller must release. Rejects with the
   * original reason if the wait is interrupted first, or was before it started,
   * and with a {@link ClosedError} if the semaphore is closed.
   *
   * The caller owns the permit once the promise fulfills, even if an
   * interruption follows before it resumes.
   */
  acquire(options?: AcquireOptions): Promise<Permit> {
    try {
      const weight = this.#weightOf(options)
      const permit = this.#take(weight, options)
      if (permit) return Promise.resolve(permit)
      return this.#enqueue((owned) => owned, { weight, options })
    } catch (error) {
      return Promise.reject(error)
    }
  }

  /**
   * Calls the work with the weight held until it settles, and returns its outcome.
   * An interruption or closure rejects as in {@link acquire} and prevents work
   * that has yet to start. It does not end work that has started, which keeps
   * its capacity until it finishes.
   */
  run<T>(work: () => T, options?: AcquireOptions): Promise<Awaited<T>> {
    try {
      const weight = this.#weightOf(options)
      const permit = this.#take(weight, options)
      if (permit) return hold(permit, work)
      return this.#enqueue((owned) => hold(owned, work), { weight, options })
    } catch (error) {
      return Promise.reject(error)
    }
  }

  /**
   * Changes the capacity at once and admits the waiting callers that now fit.
   * Owners and callers with capacity reserved keep it, even above the new
   * capacity. Zero pauses admission. Has no effect once closed.
   *
   * @throws {RangeError} if the capacity exceeds the maximum.
   */
  resize(capacity: number): void {
    checkInteger(capacity, { name: 'Capacity', min: 0, max: this.#maxCapacity })
    if (this.#closed) return
    this.#capacity = capacity
    this.#grantWaiting()
  }

  /**
   * Permanently rejects waiting and future callers with a {@link ClosedError}.
   * Owners keep their permits. Repeated calls have no effect.
   */
  close(): void {
    if (this.#closed) return
    // Set first, because applying late interruptions can run listeners that use or close this.
    this.#closed = true
    catchUp([this])
    closeTogether([this])
  }

  /** Stops admission and gives up every request, which the caller must then reject and release. */
  #end(): readonly Request[] {
    this.#closed = true
    const requests = this.#requests()
    if (requests.length === 0) return requests
    this.#waiting = undefined
    this.#granted = undefined
    this.#pending = 0
    for (const { granted, weight } of requests) if (granted) this.#inUse -= weight
    this.#reportIdle()
    return requests
  }

  #reportIdle(): void {
    if (this.#inUse === 0 && this.#pending === 0) this.#onIdle?.()
  }

  #take(weight: number, options: WaitOptions | undefined): Permit | undefined {
    const interruption = interruptionOf(options)
    if (interruption !== undefined) throw interruption.reason
    return this.#claim(weight)
  }

  #weightOf(options: WeightOptions | undefined): number {
    const weight = options?.weight
    if (weight === undefined) return 1
    checkInteger(weight, { name: 'Weight', min: 1, max: this.#maxCapacity })
    return weight
  }

  #claim(weight: number): Permit | undefined {
    if (this.#closed) throw new ClosedError()
    if (this.#waiting?.first !== undefined || !this.#fits(weight)) return undefined
    this.#inUse += weight
    return issue(this.#restore, weight)
  }

  #fits(weight: number): boolean {
    return weight <= this.#capacity - this.#inUse
  }

  readonly #restore = (weight: number): void => {
    this.#inUse -= weight
    this.#grantWaiting()
    this.#reportIdle()
    this.#onRelease?.()
  }

  /** Waits for a permit and settles as `use` does. `use` runs as ownership transfers. */
  #enqueue<T>(
    use: (permit: Permit) => T | PromiseLike<T>,
    { weight, options }: { readonly weight: number; readonly options: WaitOptions | undefined },
  ): Promise<T> {
    // An interruption during construction has no request to withdraw yet.
    let request: Request | undefined = undefined
    const waiter = new Waiter<T>(options, () => {
      if (request !== undefined) this.#withdraw(request)
    })
    if (waiter.ended) return waiter.promise
    request = {
      waiter,
      fulfill: (permit): void => waiter.resolve(() => use(permit)),
      weight,
      granted: false,
      previous: undefined,
      next: undefined,
    }
    this.#waiting ??= new LinkedQueue()
    this.#waiting.push(request)
    this.#pending++
    return waiter.promise
  }

  /** Removes an interrupted request and offers the capacity it held or blocked to those behind it. */
  #withdraw(request: Request): void {
    this.#pending--
    if (request.granted) {
      this.#granted?.delete(request)
      this.#inUse -= request.weight
    } else {
      this.#waiting?.delete(request)
    }
    this.#grantWaiting()
    this.#reportIdle()
  }

  /** Reserves capacity in arrival order, stopping at the first caller that does not fit. */
  #grantWaiting(): void {
    let request = this.#waiting?.first
    while (request !== undefined && this.#fits(request.weight)) {
      this.#grant(request)
      request = this.#waiting?.first
    }
  }

  #grant(request: Request): void {
    this.#waiting?.delete(request)
    this.#inUse += request.weight
    request.granted = true
    this.#granted ??= new LinkedQueue()
    this.#granted.push(request)
    // The last interruption check can run listeners, so it must not happen inside a release.
    void settled.then(() => this.#fulfill(request))
  }

  /** Transfers ownership unless an interruption or closure ended the wait first. */
  #fulfill(request: Request): void {
    const { waiter, fulfill } = request
    if (waiter.catchUp()) return
    this.#granted?.delete(request)
    this.#pending--
    fulfill(issue(this.#restore, request.weight))
    waiter.release()
  }

  /** Every request that has yet to end, in arrival order. */
  #requests(): Request[] {
    return [...(this.#granted?.toArray() ?? []), ...(this.#waiting?.toArray() ?? [])]
  }
}
