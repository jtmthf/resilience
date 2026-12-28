import { ClosedError } from './errors.js'
import type { DisposalHook } from './host-types.js'
import { LinkedQueue, type Linked } from './linked-queue.js'
import { interruptionOf, Waiter, type WaitOptions } from './waiter.js'

const issuer = Symbol()
let issue: (restore: () => void) => Permit

// The static block installs this hook on the prototype before any permit can be issued.
/* oxlint-disable typescript/no-unsafe-declaration-merging */
export interface Permit extends DisposalHook {}

/** Ownership of one unit of semaphore capacity. */
export class Permit {
  /* oxlint-enable typescript/no-unsafe-declaration-merging */
  #restore: (() => void) | undefined

  private constructor(key: symbol, restore: () => void) {
    if (key !== issuer) throw new TypeError('Only a semaphore can issue a permit')
    this.#restore = restore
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
    issue = (restore: () => void): Permit => new Permit(issuer, restore)
  }

  get released(): boolean {
    return this.#restore === undefined
  }

  release(): boolean {
    const restore = this.#restore
    if (!restore) return false
    this.#restore = undefined
    restore()
    return true
  }
}

/** A caller whose acquisition is pending. */
interface Request extends Linked<Request> {
  readonly waiter: Pick<Waiter<never>, 'ended' | 'catchUp' | 'reject' | 'release'>
  /** Ends the wait by giving the caller ownership. */
  readonly fulfill: (permit: Permit) => void
  /** Whether a unit is reserved for the caller. An interruption or closure returns it. */
  granted: boolean
}

const settled = Promise.resolve()

/** Holds a permit until the work settles. Work that throws synchronously rejects. */
async function hold<T>(permit: Permit, work: () => T): Promise<Awaited<T>> {
  try {
    return await work()
  } finally {
    permit.release()
  }
}

/**
 * Limits how many callers proceed at once. Callers that find every unit in use
 * wait their turn in arrival order, and nobody can take a unit ahead of them.
 */
export class Semaphore {
  readonly #capacity: number
  #inUse = 0
  #closed = false
  // Both queues are created on contention. While anyone is waiting, every unit is in use.
  #waiting: LinkedQueue<Request> | undefined
  #granted: LinkedQueue<Request> | undefined

  constructor(capacity: number) {
    if (typeof capacity !== 'number') throw new TypeError('Capacity must be a number')
    if (!Number.isSafeInteger(capacity) || capacity < 1) {
      throw new RangeError('Capacity must be a positive safe integer')
    }
    this.#capacity = capacity
  }

  get capacity(): number {
    return this.#capacity
  }

  get available(): number {
    return this.#capacity - this.#inUse
  }

  /** Units held by owners or reserved for callers about to become owners. */
  get inUse(): number {
    return this.#inUse
  }

  get closed(): boolean {
    return this.#closed
  }

  /**
   * Takes a free unit, or returns undefined if there is none.
   *
   * @throws {ClosedError} if the semaphore is closed.
   */
  tryAcquire(): Permit | undefined {
    if (this.#closed) throw new ClosedError('The semaphore is closed')
    if (this.available === 0) return undefined
    this.#inUse++
    return issue(this.#restore)
  }

  /**
   * Fulfills with a permit that the caller must release. Rejects with the
   * original reason if the wait is interrupted first, or was before it started,
   * and with a {@link ClosedError} if the semaphore is closed.
   *
   * The caller owns the permit once the promise fulfills, even if an
   * interruption follows before it resumes.
   */
  acquire(options?: WaitOptions): Promise<Permit> {
    try {
      const permit = this.#take(options)
      return permit ? Promise.resolve(permit) : this.#enqueue((granted) => granted, options)
    } catch (error) {
      return Promise.reject(error)
    }
  }

  /**
   * Calls the work with a unit held until it settles, and returns its outcome.
   * An interruption or closure rejects as in {@link acquire} and prevents work
   * that has yet to start. It does not end work that has started, which keeps
   * its unit until it finishes.
   */
  run<T>(work: () => T, options?: WaitOptions): Promise<Awaited<T>> {
    try {
      const permit = this.#take(options)
      if (permit) return hold(permit, work)
      return this.#enqueue((granted) => hold(granted, work), options)
    } catch (error) {
      return Promise.reject(error)
    }
  }

  /**
   * Permanently rejects waiting and future callers with a {@link ClosedError}.
   * Owners keep their permits. Repeated calls have no effect.
   */
  close(): void {
    for (const { waiter } of this.#pending()) waiter.catchUp()
    // Catching up can run listeners that close the semaphore or queue more callers.
    if (this.#closed) return
    this.#closed = true
    const requests = this.#pending()
    if (requests.length === 0) return
    this.#waiting = undefined
    this.#granted = undefined
    for (const { granted } of requests) if (granted) this.#inUse--
    const error = new ClosedError('The semaphore is closed')
    for (const { waiter } of requests) waiter.reject(error)
    for (const { waiter } of requests) waiter.release()
  }

  #take(options: WaitOptions | undefined): Permit | undefined {
    const interruption = interruptionOf(options)
    if (interruption !== undefined) throw interruption.reason
    return this.tryAcquire()
  }

  readonly #restore = (): void => {
    this.#inUse--
    this.#grantNext()
  }

  /** Waits for a permit and settles as `use` does. `use` runs as ownership transfers. */
  #enqueue<T>(
    use: (permit: Permit) => T | PromiseLike<T>,
    options: WaitOptions | undefined,
  ): Promise<T> {
    const waiter = new Waiter<T>(options, () => this.#withdraw(request))
    const request: Request = {
      waiter,
      fulfill: (permit): void => waiter.resolve(() => use(permit)),
      granted: false,
      previous: undefined,
      next: undefined,
    }
    if (waiter.ended) return waiter.promise
    this.#waiting ??= new LinkedQueue()
    this.#waiting.push(request)
    return waiter.promise
  }

  /** Removes an interrupted request and passes on any unit reserved for it. */
  #withdraw(request: Request): void {
    if (!request.granted) {
      this.#waiting?.delete(request)
      return
    }
    this.#granted?.delete(request)
    this.#restore()
  }

  /** Reserves a free unit for the first waiting caller. */
  #grantNext(): void {
    const request = this.#waiting?.shift()
    if (request === undefined) return
    this.#inUse++
    request.granted = true
    this.#granted ??= new LinkedQueue()
    this.#granted.push(request)
    // The last interruption check can run listeners, so it must not happen inside a release.
    void settled.then(() => this.#fulfill(request))
  }

  /** Transfers ownership unless an interruption or closure ended the wait first. */
  #fulfill(request: Request): void {
    const { waiter, fulfill } = request
    waiter.catchUp()
    if (waiter.ended) return
    this.#granted?.delete(request)
    fulfill(issue(this.#restore))
    waiter.release()
  }

  /** Every request that has yet to end, in arrival order. */
  #pending(): Request[] {
    return [...(this.#granted?.toArray() ?? []), ...(this.#waiting?.toArray() ?? [])]
  }
}
