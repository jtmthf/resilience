import type { DurationInput, TimeSource } from '@resiliencejs/time'
import { IdleResources, type Resource } from './idle-resources.js'
import { issue, hold, type Borrower, type Lease } from './lease.js'
import { checkInteger } from './check-integer.js'
import { Demand, endDemand, supplyFirst, type SupplyPass } from './demand.js'
import { ClosedError } from './errors.js'
import type { AsyncDisposalHook } from './host-types.js'
import { Creation, Supply, Validation, Warmup, type CreateContext, type Request } from './supply.js'
import { CloseDrain } from './close-drain.js'
import { Destruction, type DestructionOutcome } from './destruction.js'
import {
  emitDiagnostic,
  Quarantine,
  type DestructionFailure,
  type ResourcePoolDiagnostic,
} from './quarantine.js'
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
   * Receives lifecycle failures that no borrower observes, such as a failed destruction. Called
   * synchronously once per failure; errors it throws or rejections it returns are ignored.
   */
  readonly onDiagnostic?: ((diagnostic: ResourcePoolDiagnostic<T>) => void) | undefined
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
 *
 * Declared with `await using`, it closes and drains like {@link close}.
 */
// The static block installs the disposal hook even for consumers without its declarations.
/* oxlint-disable typescript/no-unsafe-declaration-merging */
// oxlint-disable-next-line no-unused-vars -- must match the class type parameter
export interface ResourcePool<T> extends AsyncDisposalHook {}
export class ResourcePool<T> {
  /* oxlint-enable typescript/no-unsafe-declaration-merging */
  static {
    if (typeof Symbol.asyncDispose === 'symbol') {
      Object.defineProperty(this.prototype, Symbol.asyncDispose, {
        value(this: ResourcePool<unknown>): Promise<void> {
          return this.close()
        },
        configurable: true,
        writable: true,
      })
    }
  }
  #max: number
  readonly #create: ResourcePoolOptions<T>['create']
  readonly #destruction: Destruction<T>
  readonly #validate: ResourcePoolOptions<T>['validate']
  /**
   * While anyone waits, holds only resources that nobody needs yet, because every waiting caller has
   * a check under way. Without validation it is then empty.
   */
  readonly #idle: IdleResources<T>
  readonly #quarantine = new Quarantine<T>()
  readonly #onDiagnostic: ResourcePoolOptions<T>['onDiagnostic']
  #leased = 0
  #creating = 0
  #validating = 0
  #drain: CloseDrain | undefined
  #supplying = false
  readonly #demand = new Demand<T>()
  readonly #supplyPass: SupplyPass<T>

  constructor({
    max,
    create,
    destroy,
    validate,
    idleTimeout,
    time,
    onDiagnostic,
  }: ResourcePoolOptions<T>) {
    checkInteger(max, { name: 'Maximum', min: 1, max: Number.MAX_SAFE_INTEGER })
    if (typeof create !== 'function') throw new TypeError('Expected a resource factory')
    if (destroy !== undefined && typeof destroy !== 'function')
      throw new TypeError('Expected a destroy function')
    if (validate !== undefined && typeof validate !== 'function')
      throw new TypeError('Expected a validate function')
    if (onDiagnostic !== undefined && typeof onDiagnostic !== 'function')
      throw new TypeError('Expected an onDiagnostic function')
    this.#idle = new IdleResources({ idleTimeout, time }, (resource) => {
      void this.#retire(resource)
    })
    this.#destruction = new Destruction(destroy, this.#settled)
    this.#supplyPass = {
      demand: this.#demand,
      idle: this.#idle,
      validate: validate !== undefined,
      room: (): boolean => this.size < this.#max,
      check: (candidate: Resource<T>): void => void this.#check(new Validation(candidate)),
      start: (creation: Creation<T>): void => void this.#start(creation),
    }
    this.#max = max
    this.#create = create
    this.#validate = validate
    this.#onDiagnostic = onDiagnostic
  }

  /**
   * Start enough creations to reach count occupied slots. Borrowers can use them immediately.
   * Rejects with the first failure among them. Later ones that no borrower receives are diagnostics.
   */
  async warmup(count: number): Promise<void> {
    checkInteger(count, { name: 'Warmup count', min: 0, max: this.#max })
    if (this.#closed) throw new ClosedError('The resource pool was closed')
    const warmup = new Warmup()
    const started: Promise<T>[] = []
    while (!this.closed && this.size < count && this.size < this.#max) {
      const creation = new Creation<T>(warmup)
      this.#demand.addSpare(creation)
      started.push(this.#start(creation))
    }
    await warmup.finished(started)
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
    while (this.size - this.#destruction.active > this.#max) {
      const resource = this.#idle.pop()
      if (!resource) break
      this.#destruction.reserve()
      excess.push(resource)
    }
    this.#idle.disarmIfEmpty()
    for (const resource of excess) void this.#destruction.run(resource.value)
  }

  /** The most slots that can be occupied at once. */
  get capacity(): number {
    return this.#max
  }

  /** Occupied slots, including any quarantined by failed destruction while the pool is open. */
  get size(): number {
    return (
      this.#idle.count +
      this.#leased +
      this.#creating +
      this.#validating +
      this.#destruction.active +
      this.#quarantine.count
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
    return this.#destruction.active
  }

  get closed(): boolean {
    return this.#closed
  }

  /** Slots withheld because their destruction failed. Zero once the pool is closed. */
  get quarantined(): number {
    return this.#quarantine.count
  }

  /** Capacity available for slots and lending, reduced by quarantined slots. Zero once closed. */
  get usableCapacity(): number {
    return this.#closed ? 0 : Math.max(0, this.#max - this.#quarantine.count)
  }

  /** Quarantined failures in failure order, matching the identity passed to `onDiagnostic`. */
  get destructionFailures(): readonly DestructionFailure<T>[] {
    return this.#quarantine.records
  }

  /**
   * Restores a quarantined slot after its resource was destroyed independently. Never retries
   * destruction or touches the resource. Returns true only the first time that quarantined failure
   * is reconciled while the pool is open.
   */
  reconcile(failure: DestructionFailure<T>): boolean {
    if (!this.#quarantine.remove(failure)) return false
    this.#supply()
    return true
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
   * creations to stop, destroys idle resources and retires leases on return. Quarantine ends here:
   * quarantined slots no longer count in {@link size} and are never destroyed again by the pool.
   *
   * Resolves once all tracked creations, checks, leases and destructions have finished. `options`
   * only interrupts this caller's wait; cleanup keeps running and other close waits keep waiting.
   * Calling it starts closure synchronously, even if `options` is already interrupted.
   */
  close(options?: WaitOptions): Promise<void> {
    return this.#beginClose().wait(options)
  }

  get #closed(): boolean {
    return this.#drain !== undefined
  }

  #beginClose(): CloseDrain {
    if (this.#drain !== undefined) return this.#drain
    const drain = new CloseDrain()
    // Set before anything can run listeners that use or close the pool again.
    this.#drain = drain
    this.#quarantine.clear()
    const reserved = endDemand(this.#demand, new ClosedError('The resource pool was closed'))
    for (const resource of reserved) {
      this.#leased--
      void this.#retire(resource)
    }
    this.#idle.drain()
    this.#checkDrain()
    return drain
  }

  #checkDrain(): void {
    if (this.#drain === undefined || this.#drain.settled || this.size !== 0) return
    this.#drain.complete()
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
      return issue({ resource, borrower, restore: this.#restore })
    }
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
    if (this.#supplying || this.#closed) return
    this.#supplying = true
    try {
      while (supplyFirst(this.#supplyPass));
    } finally {
      this.#supplying = false
    }
  }

  /** Calls the factory at once. It settles in a later microtask, even if the factory throws. */
  #start(creation: Creation<T>): Promise<T> {
    this.#creating++
    return creation.start({
      create: this.#create,
      created: (value) => this.#created(creation, value),
      failed: (error) => this.#failed(creation, error),
    })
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
    if (this.#closed) this.#checkDrain()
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
    if (this.#closed) this.#checkDrain()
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
    const warmupRejects = creation.failWarmup(error)
    // A failure no caller receives is a lifecycle failure, unless it is only the cancellation of an
    // abandoned call. While open, warmup delivers its first failure itself. During shutdown, any
    // outstanding failure also belongs to close.
    const unclaimed = recipient === undefined && !creation.isCancellation(error)
    const reported = unclaimed && (!warmupRejects || this.#closed)
    if (unclaimed && this.#drain !== undefined) this.#drain.fail(error)
    this.#supply()
    if (reported) emitDiagnostic(this.#onDiagnostic, { type: 'create.failed', error })
    if (this.#closed) this.#checkDrain()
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
    fulfill(issue({ resource, borrower, restore: this.#restore }))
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
    return this.size - this.#destruction.active >= this.#max
  }

  readonly #restore = (resource: Resource<T>): Promise<void> => {
    this.#leased--
    let result: Promise<void>
    if (resource.invalid) result = this.#retire(resource)
    else if (!this.#validate || this.#closed || this.#excessive || !this.#demand.first)
      result = this.#offer(resource)
    else {
      // Checked even if every caller expects something else, because it could be ready first.
      void this.#check(new Validation(resource))
      // Supplying another caller can run listeners or a factory, so it must not happen inside release.
      void settled.then(() => this.#supply())
      result = settled
    }
    if (this.#closed) this.#checkDrain()
    return result
  }

  #retire(resource: Resource<T>): Promise<void> {
    // Reserve the slot first: cancelling the idle timer can run callbacks that reenter the pool.
    this.#destruction.reserve()
    this.#idle.disarmIfEmpty()
    return this.#destruction.run(resource.value)
  }

  readonly #settled = (value: T, outcome: DestructionOutcome): void => {
    if (!outcome.failed) {
      this.#supply()
    } else {
      const failure = this.#quarantine.make(outcome.error, value)
      if (this.#drain !== undefined) {
        this.#drain.fail(outcome.error)
      } else {
        this.#quarantine.add(failure)
        if (this.#idle.count > 0) this.#trim()
      }
      emitDiagnostic(this.#onDiagnostic, { type: 'destruction.failed', failure })
    }
    if (this.#closed) this.#checkDrain()
  }
}
