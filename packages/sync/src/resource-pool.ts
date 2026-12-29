import type { DurationInput, TimeSource } from '@resiliencejs/time'
import { IdleResources, type Resource } from './idle-resources.js'
import { issue, hold, dispose, type Borrower, type Lease } from './lease.js'
import { checkInteger } from './check-integer.js'
import { Demand } from './demand.js'
import { ClosedError } from './errors.js'
import {
  contextOf,
  Creation,
  Supply,
  Validation,
  type CreateContext,
  type Request,
} from './supply.js'
import { interruptionOf, Waiter, type WaitOptions } from './waiter.js'

const settled = Promise.resolve()

export interface ResourcePoolOptions<T> {
  /** The most resources that can exist at once, a positive safe integer. */
  readonly max: number
  /** How long a resource may remain idle after each return. */
  readonly idleTimeout?: DurationInput | undefined
  readonly time?: Pick<TimeSource, 'monotonicNow' | 'schedule'> | undefined
  readonly destroy?: ((value: T) => void | PromiseLike<void>) | undefined
  readonly create: (context: CreateContext) => T | PromiseLike<T>
  /**
   * Checks a resource that has been lent or idle before the pool lends it. The pool destroys it
   * unless the result is `true`, so throwing or rejecting also counts as unhealthy. A resource that
   * goes straight from the factory to a caller is not checked. Nothing interrupts a check, and its
   * slot stays occupied until it settles, so it should limit its own duration.
   */
  readonly validate?: ((value: T) => boolean | PromiseLike<boolean>) | undefined
}

/**
 * Lends each resource to one borrower at a time and creates more on demand, up to a maximum.
 * Callers wait in arrival order for whichever resource is ready first.
 */
export class ResourcePool<T> {
  #max: number
  readonly #create: ResourcePoolOptions<T>['create']
  readonly #destroy: ResourcePoolOptions<T>['destroy']
  readonly #validate: ResourcePoolOptions<T>['validate']
  /**
   * While anyone waits, holds only resources that nobody needs yet, because every waiting caller has
   * a check under way. Without validation it is then empty.
   */
  readonly #idle: IdleResources<T>
  readonly #failures: unknown[] = []
  #leased = 0
  #creating = 0
  #validating = 0
  #destroying = 0
  #closed = false
  #supplying = false
  readonly #demand = new Demand<T>()

  constructor({ max, create, destroy, validate, idleTimeout, time }: ResourcePoolOptions<T>) {
    checkInteger(max, { name: 'Maximum', min: 1, max: Number.MAX_SAFE_INTEGER })
    if (typeof create !== 'function') throw new TypeError('Expected a resource factory')
    if (destroy !== undefined && typeof destroy !== 'function')
      throw new TypeError('Expected a destroy function')
    if (validate !== undefined && typeof validate !== 'function')
      throw new TypeError('Expected a validate function')
    this.#idle = new IdleResources({ idleTimeout, time }, (resource) => {
      void this.#retire(resource)
    })
    this.#max = max
    this.#destroy = destroy
    this.#create = create
    this.#validate = validate
  }

  /** Start enough creations to reach count occupied slots. Borrowers can use them immediately. */
  async warmup(count: number): Promise<void> {
    checkInteger(count, { name: 'Warmup count', min: 0, max: this.#max })
    if (this.#closed) throw new ClosedError('The resource pool was closed')
    const started: Promise<T>[] = []
    while (!this.closed && this.size < count && this.size < this.#max) {
      const creation = new Creation<T>()
      this.#demand.addSpare(creation)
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
      this.#idle.count +
      this.#leased +
      this.#creating +
      this.#validating +
      this.#destroying +
      this.#failures.length
    )
  }

  /** Resources ready to lend, or to check first if the pool validates. */
  get idle(): number {
    return this.#idle.count
  }

  /** Resources held by borrowers or reserved for callers about to become borrowers. */
  get leased(): number {
    return this.#leased
  }

  /** Callers that have yet to become borrowers, including those with a resource reserved. */
  get pending(): number {
    return this.#demand.size
  }

  /** Factory calls that have yet to settle, including those told to stop. */
  get creating(): number {
    return this.#creating
  }

  /** Checks of recycled resources that have yet to settle, including any no caller needs now. */
  get validating(): number {
    return this.#validating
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
   * any still being created or checked are destroyed once the pool has them back. Does not wait for
   * that work, which the snapshots still count. Repeated calls have no effect.
   */
  close(): void {
    if (this.#closed) return
    // Set first, because applying late interruptions can run listeners that use or close the pool.
    this.#closed = true
    for (const { waiter } of this.#demand.requests) waiter.catchUp()
    const { requests } = this.#demand
    const unfinished = [...this.#demand.clear()]
    for (const { supply } of requests) {
      if (supply instanceof Supply) unfinished.push(supply)
      else if (supply !== undefined) {
        this.#leased--
        this.#idle.push(supply)
      }
    }

    const error = new ClosedError('The resource pool was closed')
    for (const { waiter } of requests) waiter.reject(error)
    for (const { waiter } of requests) waiter.release()
    for (const supply of unfinished) supply.stop(error)
    for (let resource = this.#idle.pop(); resource; resource = this.#idle.pop()) {
      void this.#retire(resource)
    }
  }

  /** Lends an idle resource at once, if there is one that needs no check. */
  #take(borrower: Borrower, options: WaitOptions | undefined): Lease<T> | undefined {
    for (;;) {
      // Retiring an expired resource can close the pool or interrupt the caller.
      const interruption = interruptionOf(options)
      if (interruption !== undefined) throw interruption.reason
      if (this.#closed) throw new ClosedError('The resource pool was closed')
      if (this.#validate) return undefined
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
    this.#demand.add(request)
    this.#supply()
    return waiter.promise
  }

  /**
   * Finds a supply for each caller without one: a check of a recycled resource if possible, then a
   * spare creation, or a new one if a slot is free. Listeners and factories that it runs can use the
   * pool. The call in progress serves any callers they add, because nesting once per caller would
   * overflow the stack.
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

  /** Supplies or interrupts the first caller without a supply. Returns false if it must wait. */
  #supplyFirst(): boolean {
    const request = this.#demand.firstUnsupplied
    if (request === undefined) return false
    const spare = this.#demand.firstSpare
    // Without validation, nobody waits beside an idle resource.
    if (this.#validate && !(spare instanceof Validation)) {
      const candidate = this.#idle.take()
      if (candidate !== undefined) {
        if (candidate !== 'expired') void this.#check(new Validation(candidate))
        // Destroying an expired resource or cancelling the idle timer can change who is first.
        this.#idle.disarmIfEmpty()
        return true
      }
    }
    if (spare) {
      // An overdue caller must not capture work that could serve the next one.
      if (request.waiter.catchUp()) return true
      this.#demand.assign(spare, request)
      return true
    }
    if (this.size >= this.#max) return false
    // A creation for a caller whose deadline has passed would only hold up the next one.
    if (request.waiter.catchUp()) return true
    const creation = new Creation<T>()
    this.#demand.assign(creation, request)
    void this.#start(creation)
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

  /** Marks work settled and catches its recipient up while its slot is still counted. */
  #settle(supply: Supply<T>): Request<T> | undefined {
    const recipient = this.#demand.settle(supply)
    if (recipient?.waiter.catchUp() === true) return undefined
    return recipient
  }

  #created(creation: Creation<T>, value: T): void {
    const recipient = this.#settle(creation)
    this.#creating--
    this.#ready(
      { value, invalid: false, expiry: undefined, previous: undefined, next: undefined },
      recipient,
    )
  }

  /** Routes a new or healthy resource that was meant for the recipient, if any. */
  #ready(resource: Resource<T>, recipient: Request<T> | undefined): void {
    if (this.#excessive) {
      this.#discard(resource, recipient)
      return
    }
    if (recipient) this.#demand.supplyFromFirst(recipient)
    void this.#offer(resource)
  }

  /** Destroys a resource that its recipient cannot have, and finds the recipient another. */
  #discard(resource: Resource<T>, recipient: Request<T> | undefined): void {
    if (recipient) this.#demand.supplyFromLast(recipient)
    void this.#retire(resource)
    this.#supply()
  }

  /** Checks a recycled resource for whichever caller is next. The slot stays occupied throughout. */
  async #check(validation: Validation<T>): Promise<void> {
    const { resource } = validation
    this.#validating++
    this.#demand.addSpare(validation)
    let healthy = false
    try {
      // The check can use the pool, so it must not run inside a release.
      await settled
      healthy = !this.#closed && (await this.#validate?.(resource.value)) === true
    } catch {
      // A check that fails cannot vouch for the resource.
    }
    const recipient = this.#settle(validation)
    this.#validating--
    if (healthy) this.#ready(resource, recipient)
    else this.#discard(resource, recipient)
  }

  #failed(creation: Creation<T>, error: unknown): void {
    // An overdue deadline came before the failure. Applying it can run listeners that use the pool.
    if (typeof creation.recipient === 'object') creation.recipient.waiter.catchUp()
    this.#creating--
    const recipient = this.#demand.settle(creation)
    if (recipient) {
      this.#demand.delete(recipient)
      recipient.waiter.reject(error)
      recipient.waiter.release()
    }
    this.#supply()
  }

  /** Routes a resource that needs no check to the first caller, idle storage or destruction. */
  #offer(resource: Resource<T>): Promise<void> {
    if (this.#closed || this.#excessive) return this.#retire(resource)
    const request = this.#demand.first
    if (request === undefined) {
      this.#idle.push(resource)
      return settled
    }
    const leavesSpare = this.#demand.reserve(resource, request)
    this.#leased++
    // The last interruption check can run listeners, so it must not happen inside a release.
    void settled.then(() => this.#fulfill(request, resource))
    // Catching up a caller for the spare can run listeners, so it must not happen inside a release.
    if (leavesSpare) void settled.then(() => this.#supply())
    return settled
  }

  /** Transfers ownership unless an interruption or closure ended the wait first. */
  #fulfill(request: Request<T>, resource: Resource<T>): void {
    const { waiter, fulfill, borrower } = request
    if (waiter.catchUp()) return
    this.#demand.delete(request)
    fulfill(this.#lend(resource, borrower))
    waiter.release()
  }

  /** Removes an interrupted caller and passes on what it leaves behind. */
  #withdraw(request: Request<T>, reason: unknown): void {
    this.#demand.delete(request)
    const { supply } = request
    if (supply instanceof Supply) supply.stop(reason)
    else if (supply !== undefined) {
      this.#leased--
      void this.#offer(supply)
    }
  }

  /** Whether a resource that is no longer counted has no slot to return to, because capacity shrank. */
  get #excessive(): boolean {
    return this.#retained >= this.#max
  }

  readonly #restore = (resource: Resource<T>): Promise<void> => {
    this.#leased--
    if (resource.invalid) return this.#retire(resource)
    if (!this.#validate || this.#closed || this.#excessive || !this.#demand.first)
      return this.#offer(resource)
    // Checked even if every caller expects something else, because it could be ready first.
    void this.#check(new Validation(resource))
    // Supplying another caller can run listeners or a factory, so it must not happen inside release.
    void settled.then(() => this.#supply())
    return settled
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
