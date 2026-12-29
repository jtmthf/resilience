import type { DurationInput, TimeSource } from '@resiliencejs/time'
import { IdleResources, type Resource } from './idle-resources.js'
import { issue, hold, dispose, type Borrower, type Lease } from './lease.js'
import { checkInteger } from './check-integer.js'
import { ClosedError } from './errors.js'
import type { NativeSignal } from './host-types.js'
import { LinkedQueue, type Linked } from './linked-queue.js'
import { interruptionOf, Waiter, type WaitOptions } from './waiter.js'

const settled = Promise.resolve()

/** What a factory can use while it creates a resource. */
export interface CreateContext {
  /**
   * Aborts if the pool closes, or the caller expecting the creation is interrupted, while the
   * factory runs. A caller for whom another resource is already reserved no longer expects it.
   * The pool still takes any resource that the factory goes on to produce, so the resource itself
   * should not follow this signal.
   */
  readonly signal: NativeSignal
}

export interface ResourcePoolOptions<T> {
  /** The most resources that can exist at once, a positive safe integer. */
  readonly max: number
  /** How long a resource may remain idle after each return. */
  readonly idleTimeout?: DurationInput | undefined
  readonly time?: Pick<TimeSource, 'monotonicNow' | 'schedule'> | undefined
  readonly destroy?: ((value: T) => void | PromiseLike<void>) | undefined
  readonly create: (context: CreateContext) => T | PromiseLike<T>
}

/** An unfinished factory call. */
class Creation<T> implements Linked<Creation<T>> {
  #controller: AbortController | undefined
  /**
   * The waiting caller who receives a failure. A spare creation has none until another caller needs
   * it. One told to stop is for nobody, because its failure says nothing about any other caller.
   */
  recipient: Request<T> | 'spare' | 'nobody' = 'spare'
  previous: Creation<T> | undefined
  next: Creation<T> | undefined

  /** Created on first use, because many factories never read it. */
  get signal(): AbortSignal {
    this.#controller ??= new AbortController()
    return this.#controller.signal
  }

  stop(reason: unknown): void {
    this.recipient = 'nobody'
    this.#controller ??= new AbortController()
    this.#controller.abort(reason)
  }
}

function contextOf<T>(creation: Creation<T>): CreateContext {
  return {
    get signal(): NativeSignal {
      return creation.signal
    },
  }
}

/** A caller whose acquisition is pending. */
interface Request<T> extends Linked<Request<T>> {
  readonly waiter: Pick<Waiter<never>, 'catchUp' | 'reject' | 'release'>
  /** Ends the wait by giving the caller the lease. */
  readonly fulfill: (lease: Lease<T>) => void
  readonly borrower: Borrower
  /** The creation meant for the caller, or the resource reserved for it. */
  supply: Creation<T> | Resource<T> | undefined
}

/**
 * Lends each resource to one borrower at a time and creates more on demand, up to a maximum.
 * Callers wait in arrival order for whichever resource is ready first.
 */
export class ResourcePool<T> {
  #max: number
  readonly #create: ResourcePoolOptions<T>['create']
  readonly #destroy: ResourcePoolOptions<T>['destroy']
  /** Empty while anyone waits, because a free resource goes to the first caller. */
  readonly #idle: IdleResources<T>
  readonly #failures: unknown[] = []
  #leased = 0
  #creating = 0
  #destroying = 0
  #pending = 0
  #closed = false
  #supplying = false
  // Callers in arrival order: those with a reserved resource, then a creation, then neither. A
  // creation always goes to the first caller without one, so each queue follows the one before it.
  #reserved = new LinkedQueue<Request<T>>()
  #expecting = new LinkedQueue<Request<T>>()
  #unsupplied = new LinkedQueue<Request<T>>()
  /** Pending creations whose callers were served another way. */
  #spare = new LinkedQueue<Creation<T>>()

  constructor({ max, create, destroy, idleTimeout, time }: ResourcePoolOptions<T>) {
    checkInteger(max, { name: 'Maximum', min: 1, max: Number.MAX_SAFE_INTEGER })
    if (typeof create !== 'function') throw new TypeError('Expected a resource factory')
    if (destroy !== undefined && typeof destroy !== 'function')
      throw new TypeError('Expected a destroy function')
    this.#idle = new IdleResources({ idleTimeout, time }, (resource) => {
      void this.#retire(resource)
    })
    this.#max = max
    this.#destroy = destroy
    this.#create = create
  }

  /** Start enough creations to reach count occupied slots. Borrowers can use them immediately. */
  async warmup(count: number): Promise<void> {
    checkInteger(count, { name: 'Warmup count', min: 0, max: this.#max })
    if (this.#closed) throw new ClosedError('The resource pool was closed')
    const started: Promise<T>[] = []
    while (!this.closed && this.size < count && this.size < this.#max) {
      const creation = new Creation<T>()
      this.#spare.push(creation)
      started.push(this.#start(creation))
    }
    await Promise.all(started)
  }

  /** Change capacity immediately, preserving owners. Zero pauses new reservations. */
  resize(capacity: number): void {
    checkInteger(capacity, { name: 'Capacity', min: 0, max: Number.MAX_SAFE_INTEGER })
    if (this.#closed) return
    this.#max = capacity
    this.#trim()
    this.#supply()
  }

  #trim(): void {
    // Account for the entire batch before any destroy callback can borrow from the pool.
    const excess: Resource<T>[] = []
    while (this.#retained > this.#max) {
      const resource = this.#idle.pop()
      if (!resource) break
      this.#destroying++
      excess.push(resource)
    }
    for (const resource of excess) void this.#destroyOne(resource)
  }

  // Pending destruction already pays down excess, but occupies a slot until it succeeds.
  get #retained(): number {
    return this.size - this.#destroying
  }

  /** The most slots that can be occupied at once. */
  get capacity(): number {
    return this.#max
  }

  /** Occupied slots, including any whose destruction failed. */
  get size(): number {
    return (
      this.#idle.count + this.#leased + this.#creating + this.#destroying + this.#failures.length
    )
  }

  /** Resources ready to lend. */
  get idle(): number {
    return this.#idle.count
  }

  /** Resources held by borrowers or reserved for callers about to become borrowers. */
  get leased(): number {
    return this.#leased
  }

  /** Callers that have yet to become borrowers, including those with a resource reserved. */
  get pending(): number {
    return this.#pending
  }

  /** Factory calls that have yet to settle, including those told to stop. */
  get creating(): number {
    return this.#creating
  }

  /** Destructions that have yet to settle. */
  get destroying(): number {
    return this.#destroying
  }

  get closed(): boolean {
    return this.#closed
  }

  /** Failed destructions still occupy their slots. */
  get destructionFailures(): readonly unknown[] {
    return this.#failures.slice()
  }

  /**
   * Fulfills with a lease that the caller must release. Rejects with the original reason if the
   * wait is interrupted first, or was before it started, with the factory's error if the creation
   * meant for this caller fails, and with a {@link ClosedError} if the pool is closed.
   *
   * The caller owns the lease once the promise fulfills, even if an interruption follows before it
   * resumes.
   */
  acquire(options?: WaitOptions): Promise<Lease<T>> {
    try {
      const lease = this.#take('caller', options)
      if (lease) return Promise.resolve(lease)
      return this.#enqueue((owned) => owned, { borrower: 'caller', options })
    } catch (error) {
      return Promise.reject(error)
    }
  }

  /**
   * Lends a resource to the work until it settles, and returns its outcome. An interruption,
   * factory failure or closure rejects as in {@link acquire} and prevents work that has yet to
   * start. It does not end work that has started, which keeps its resource until it finishes.
   */
  use<R>(work: (value: T, lease: Lease<T>) => R, options?: WaitOptions): Promise<Awaited<R>> {
    try {
      const lease = this.#take('callback', options)
      if (lease) return hold(lease, work)
      return this.#enqueue((owned) => hold(owned, work), { borrower: 'callback', options })
    } catch (error) {
      return Promise.reject(error)
    }
  }

  /**
   * Permanently rejects waiting and future callers with a {@link ClosedError}, tells unfinished
   * creations to stop and destroys idle resources. Borrowers keep their leases. Their resources and
   * any created late are destroyed once the pool has them back. Does not wait for that work, which
   * the snapshots still count. Repeated calls have no effect.
   */
  close(): void {
    if (this.#closed) return
    // Set first, because applying late interruptions can run listeners that use or close the pool.
    this.#closed = true
    for (const { waiter } of this.#requests()) waiter.catchUp()
    const requests = this.#requests()
    const creations = this.#spare.toArray()
    for (const { supply } of requests) {
      if (supply instanceof Creation) creations.push(supply)
      else if (supply !== undefined) {
        this.#leased--
        this.#idle.push(supply)
      }
    }
    this.#reserved = new LinkedQueue()
    this.#expecting = new LinkedQueue()
    this.#unsupplied = new LinkedQueue()
    this.#spare = new LinkedQueue()
    this.#pending = 0

    const error = new ClosedError('The resource pool was closed')
    for (const { waiter } of requests) waiter.reject(error)
    for (const { waiter } of requests) waiter.release()
    for (const creation of creations) creation.stop(error)
    for (let resource = this.#idle.pop(); resource; resource = this.#idle.pop()) {
      void this.#retire(resource)
    }
  }

  /** Lends an idle resource at once, if there is one. */
  #take(borrower: Borrower, options: WaitOptions | undefined): Lease<T> | undefined {
    for (;;) {
      // Retiring an expired resource can close the pool or interrupt the caller.
      const interruption = interruptionOf(options)
      if (interruption !== undefined) throw interruption.reason
      if (this.#closed) throw new ClosedError('The resource pool was closed')
      const resource = this.#idle.take()
      if (resource === undefined) return undefined
      if (resource === 'expired') continue
      this.#leased++
      if (this.#idle.disarmIfEmpty()) {
        const interrupted = interruptionOf(options)
        if (interrupted !== undefined || this.closed) {
          void this.#restore(resource)
          throw interrupted !== undefined
            ? interrupted.reason
            : new ClosedError('The resource pool was closed')
        }
      }
      return this.#lend(resource, borrower)
    }
  }

  #lend(resource: Resource<T>, borrower: Borrower): Lease<T> {
    return issue({ resource, borrower, restore: this.#restore })
  }

  /** Waits for a lease and settles as `use` does. `use` runs as ownership transfers. */
  #enqueue<R>(
    use: (lease: Lease<T>) => R | PromiseLike<R>,
    {
      borrower,
      options,
    }: { readonly borrower: Borrower; readonly options?: WaitOptions | undefined },
  ): Promise<R> {
    // An interruption during construction has no request to withdraw yet.
    let request: Request<T> | undefined = undefined
    const waiter = new Waiter<R>(options, (reason) => {
      if (request !== undefined) this.#withdraw(request, reason)
    })
    if (waiter.ended) return waiter.promise
    request = {
      waiter,
      fulfill: (lease): void => waiter.resolve(() => use(lease)),
      borrower,
      supply: undefined,
      previous: undefined,
      next: undefined,
    }
    this.#unsupplied.push(request)
    this.#pending++
    this.#supply()
    return waiter.promise
  }

  /**
   * Finds a creation for each caller without one: a spare if possible, or a new one if a slot is
   * free. Listeners and factories that it runs can use the pool. The call in progress serves any
   * callers they add, because nesting once per caller would overflow the stack.
   */
  #supply(): void {
    if (this.#supplying) return
    this.#supplying = true
    try {
      while (this.#supplyFirst());
    } finally {
      this.#supplying = false
    }
  }

  /** Supplies or interrupts the first caller without a creation. Returns false if it must wait. */
  #supplyFirst(): boolean {
    const request = this.#unsupplied.first
    if (request === undefined) return false
    const spare = this.#spare.first
    if (spare === undefined) {
      if (this.size >= this.#max) return false
      // A creation for a caller whose deadline has passed would only hold up the next one.
      if (request.waiter.catchUp()) return true
    } else {
      this.#spare.delete(spare)
    }
    const creation = spare ?? new Creation<T>()
    this.#unsupplied.delete(request)
    this.#expecting.push(request)
    request.supply = creation
    creation.recipient = request
    if (spare === undefined) void this.#start(creation)
    return true
  }

  /** Calls the factory at once. It settles in a later microtask, even if the factory throws. */
  #start(creation: Creation<T>): Promise<T> {
    this.#creating++
    let settling: Promise<T>
    try {
      settling = Promise.resolve(this.#create(contextOf(creation)))
    } catch (error) {
      settling = Promise.reject(error)
    }
    settling.then(
      (value) => this.#created(creation, value),
      (error: unknown) => this.#failed(creation, error),
    )
    return settling
  }

  #created(creation: Creation<T>, value: T): void {
    const recipient = this.#detach(creation)
    if (recipient) {
      // Normally the first caller takes the resource. If shrink consumes it instead,
      // keep creations assigned to the oldest callers and return the newest to the queue.
      const excess = this.#retained >= this.#max
      const displaced = excess ? this.#expecting.last : this.#expecting.first
      recipient.supply = undefined
      if (displaced?.supply instanceof Creation) {
        recipient.supply = displaced.supply
        recipient.supply.recipient = recipient
        displaced.supply = undefined
      }
      if (excess && displaced) {
        this.#expecting.delete(displaced)
        this.#unsupplied.prepend(displaced)
        if (this.#spare.first) this.#supply()
      }
    }
    void this.#offer({
      value,
      invalid: false,
      expiry: undefined,
      previous: undefined,
      next: undefined,
    })
  }

  #failed(creation: Creation<T>, error: unknown): void {
    // An overdue deadline came before the failure. Applying it can run listeners that use the pool.
    if (typeof creation.recipient === 'object') creation.recipient.waiter.catchUp()
    const recipient = this.#detach(creation)
    if (recipient) {
      this.#expecting.delete(recipient)
      this.#pending--
      recipient.waiter.reject(error)
      recipient.waiter.release()
    }
    this.#supply()
  }

  /** Forgets a settled creation, even if its factory keeps the context, and returns its recipient. */
  #detach(creation: Creation<T>): Request<T> | undefined {
    this.#creating--
    const { recipient } = creation
    if (recipient === 'spare') this.#spare.delete(creation)
    creation.recipient = 'nobody'
    return typeof recipient === 'object' ? recipient : undefined
  }

  /** Routes a resource that nobody owns to the first caller, idle storage or destruction. */
  #offer(resource: Resource<T>): Promise<void> {
    if (this.#closed || this.#retained >= this.#max) return this.#retire(resource)
    const queue = this.#expecting.first === undefined ? this.#unsupplied : this.#expecting
    const request = queue.first
    if (request === undefined) {
      this.#idle.push(resource)
      return settled
    }
    queue.delete(request)
    const { supply } = request
    request.supply = resource
    this.#reserved.push(request)
    this.#leased++
    // The last interruption check can run listeners, so it must not happen inside a release.
    void settled.then(() => this.#fulfill(request, resource))
    if (supply instanceof Creation) {
      supply.recipient = 'spare'
      this.#spare.push(supply)
      this.#supply()
    }
    return settled
  }

  /** Transfers ownership unless an interruption or closure ended the wait first. */
  #fulfill(request: Request<T>, resource: Resource<T>): void {
    const { waiter, fulfill, borrower } = request
    if (waiter.catchUp()) return
    this.#reserved.delete(request)
    this.#pending--
    fulfill(this.#lend(resource, borrower))
    waiter.release()
  }

  /** Removes an interrupted caller and passes on what it leaves behind. */
  #withdraw(request: Request<T>, reason: unknown): void {
    this.#pending--
    const { supply } = request
    if (supply === undefined) this.#unsupplied.delete(request)
    else if (supply instanceof Creation) {
      this.#expecting.delete(request)
      supply.stop(reason)
    } else {
      this.#reserved.delete(request)
      this.#leased--
      void this.#offer(supply)
    }
  }

  /** Every request that has yet to end, in arrival order. */
  #requests(): Request<T>[] {
    return [
      ...this.#reserved.toArray(),
      ...this.#expecting.toArray(),
      ...this.#unsupplied.toArray(),
    ]
  }

  readonly #restore = (resource: Resource<T>): Promise<void> => {
    this.#leased--
    return resource.invalid ? this.#retire(resource) : this.#offer(resource)
  }

  #retire(resource: Resource<T>): Promise<void> {
    this.#destroying++
    return this.#destroyOne(resource)
  }

  // A synchronous failure can require more destruction. Unwind before trimming again.
  #cleanup(value: T): unknown {
    try {
      return this.#destroy ? this.#destroy(value) : dispose(value)
    } catch (error) {
      return Promise.reject(error)
    }
  }

  async #destroyOne({ value }: Resource<T>): Promise<void> {
    this.#idle.disarmIfEmpty()
    try {
      // Awaiting even synchronous cleanup keeps the listeners and factory that run once the slot is
      // free out of the release.
      await this.#cleanup(value)
      this.#destroying--
    } catch (error) {
      // A failed destruction might leave a live resource. Quarantine its slot.
      this.#destroying--
      this.#failures.push(error)
      if (!this.#closed && this.#idle.count > 0) this.#trim()
      return
    }
    this.#supply()
  }
}
