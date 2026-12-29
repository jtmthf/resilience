import { checkInteger } from './check-integer.js'
import { dispose } from './dispose.js'
import { ClosedError } from './errors.js'
import type { NativeSignal } from './host-types.js'
import { hold, issueLease, type Borrower, type Lease, type Resource } from './lease.js'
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

/** Unfinished work that can end with a resource to lend. */
abstract class Supply<T> implements Linked<Supply<T>> {
  /**
   * The waiting caller that the work is meant for. Spare work has none until another caller needs
   * it. Abandoned work is for nobody, because it might never settle. Any resource it still ends with
   * goes to the first caller.
   */
  recipient: Request<T> | 'spare' | 'nobody' = 'spare'
  previous: Supply<T> | undefined
  next: Supply<T> | undefined

  /** Abandons the work, and tells it why if it can listen. */
  stop(_reason: unknown): void {
    this.recipient = 'nobody'
  }
}

/** An unfinished check of a recycled resource. It continues after its caller leaves. */
class Validation<T> extends Supply<T> {
  readonly resource: Resource<T>

  constructor(resource: Resource<T>) {
    super()
    this.resource = resource
  }
}

/**
 * An unfinished factory call. Its recipient receives a failure. The failure of one told to stop
 * says nothing about any other caller.
 */
class Creation<T> extends Supply<T> {
  #controller: AbortController | undefined

  /** Created on first use, because many factories never read it. */
  get signal(): AbortSignal {
    this.#controller ??= new AbortController()
    return this.#controller.signal
  }

  override stop(reason: unknown): void {
    super.stop(reason)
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
  /** The work meant for the caller, or the resource reserved for it. */
  supply: Supply<T> | Resource<T> | undefined
}

/**
 * Lends each resource to one borrower at a time and creates more on demand, up to a maximum.
 * Callers wait in arrival order for whichever resource is ready first.
 */
export class ResourcePool<T> {
  readonly #max: number
  readonly #create: ResourcePoolOptions<T>['create']
  readonly #destroy: ResourcePoolOptions<T>['destroy']
  readonly #validate: ResourcePoolOptions<T>['validate']
  /**
   * While anyone waits, holds only resources that nobody needs yet, because every waiting caller has
   * a check under way. Without validation it is then empty.
   */
  readonly #idle: Resource<T>[] = []
  readonly #failures: unknown[] = []
  #leased = 0
  #creating = 0
  #validating = 0
  #destroying = 0
  #pending = 0
  #closed = false
  #supplying = false
  // Callers in arrival order: those with a reserved resource, then a supply, then neither. A supply
  // always goes to the first caller without one, so each queue follows the one before it.
  #reserved = new LinkedQueue<Request<T>>()
  #expecting = new LinkedQueue<Request<T>>()
  #unsupplied = new LinkedQueue<Request<T>>()
  /** Unfinished work that no caller expects, checks before creations. */
  #spare = new LinkedQueue<Supply<T>>()

  constructor({ max, create, destroy, validate }: ResourcePoolOptions<T>) {
    checkInteger(max, { name: 'Maximum', min: 1, max: Number.MAX_SAFE_INTEGER })
    if (typeof create !== 'function') throw new TypeError('Expected a resource factory')
    if (destroy !== undefined && typeof destroy !== 'function')
      throw new TypeError('Expected a destroy function')
    if (validate !== undefined && typeof validate !== 'function')
      throw new TypeError('Expected a validate function')
    this.#max = max
    this.#destroy = destroy
    this.#create = create
    this.#validate = validate
  }

  /** The most slots that can be occupied at once. */
  get capacity(): number {
    return this.#max
  }

  /** Occupied slots, including any whose destruction failed. */
  get size(): number {
    return (
      this.#idle.length +
      this.#leased +
      this.#creating +
      this.#validating +
      this.#destroying +
      this.#failures.length
    )
  }

  /** Resources ready to lend, or to check first if the pool validates. */
  get idle(): number {
    return this.#idle.length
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
    for (const { waiter } of this.#requests()) waiter.catchUp()
    const requests = this.#requests()
    const unfinished = this.#spare.toArray()
    for (const { supply } of requests) {
      if (supply instanceof Supply) unfinished.push(supply)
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
    for (const supply of unfinished) supply.stop(error)
    for (let resource = this.#idle.pop(); resource; resource = this.#idle.pop()) {
      void this.#retire(resource)
    }
  }

  /** Lends an idle resource at once, if there is one that needs no check. */
  #take(borrower: Borrower, options: WaitOptions | undefined): Lease<T> | undefined {
    const interruption = interruptionOf(options)
    if (interruption !== undefined) throw interruption.reason
    if (this.#closed) throw new ClosedError('The resource pool was closed')
    const resource = this.#validate ? undefined : this.#idle.pop()
    if (!resource) return undefined
    this.#leased++
    return this.#lend(resource, borrower)
  }

  #lend(resource: Resource<T>, borrower: Borrower): Lease<T> {
    return issueLease({ resource, borrower, restore: this.#restore })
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
    const request = this.#unsupplied.first
    if (request === undefined) return false
    const spare = this.#findSpare()
    if (spare) {
      this.#spare.delete(spare)
      this.#expect(request, spare)
      return true
    }
    if (this.size >= this.#max) return false
    // A creation for a caller whose deadline has passed would only hold up the next one.
    if (request.waiter.catchUp()) return true
    const creation = new Creation<T>()
    this.#expect(request, creation)
    this.#start(creation)
    return true
  }

  /** Prefers a check to a creation, and starts one if a resource is idle. */
  #findSpare(): Supply<T> | undefined {
    if (!(this.#spare.first instanceof Validation)) {
      const candidate = this.#idle.pop()
      if (candidate) void this.#check(new Validation(candidate))
    }
    return this.#spare.first
  }

  #expect(request: Request<T>, supply: Supply<T>): void {
    this.#unsupplied.delete(request)
    this.#expecting.push(request)
    request.supply = supply
    supply.recipient = request
  }

  /** Makes work available to the next caller without any. */
  #addSpare(supply: Supply<T>): void {
    supply.recipient = 'spare'
    if (supply instanceof Validation) this.#spare.unshift(supply)
    else this.#spare.push(supply)
  }

  /** Calls the factory at once. It settles in a later microtask, even if the factory throws. */
  #start(creation: Creation<T>): void {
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
  }

  #created(creation: Creation<T>, value: T): void {
    this.#creating--
    const recipient = this.#detach(creation)
    this.#ready({ value, invalid: false }, recipient)
  }

  /** The first caller takes a new or healthy resource, so its recipient gets that caller's work. */
  #ready(resource: Resource<T>, recipient: Request<T> | undefined): void {
    if (recipient) this.#handOver({ from: this.#expecting.first, to: recipient })
    void this.#offer(resource)
  }

  /** Checks a recycled resource for whichever caller is next. The slot stays occupied throughout. */
  async #check(validation: Validation<T>): Promise<void> {
    const { resource } = validation
    this.#validating++
    this.#addSpare(validation)
    let healthy = false
    try {
      // The check can use the pool, so it must not run inside a release.
      await settled
      healthy = !this.#closed && (await this.#validate?.(resource.value)) === true
    } catch {
      // A check that fails cannot vouch for the resource.
    }
    this.#validating--
    const recipient = this.#detach(validation)
    if (healthy) {
      this.#ready(resource, recipient)
      return
    }
    if (recipient) this.#resupply(recipient)
    void this.#retire(resource)
    this.#supply()
  }

  /** Gives a caller whose supply has ended the work meant for another one, if any. */
  #handOver({
    from,
    to,
  }: {
    readonly from: Request<T> | undefined
    readonly to: Request<T>
  }): void {
    to.supply = undefined
    if (!(from?.supply instanceof Supply)) return
    to.supply = from.supply
    to.supply.recipient = to
    from.supply = undefined
  }

  /**
   * Keeps a caller waiting after its candidate proved unhealthy. It takes over the work meant for
   * the last caller with any, who waits for a new supply instead, so the queues stay in order.
   */
  #resupply(request: Request<T>): void {
    const { last } = this.#expecting
    this.#handOver({ from: last, to: request })
    if (last === undefined) return
    this.#expecting.delete(last)
    this.#unsupplied.unshift(last)
  }

  #failed(creation: Creation<T>, error: unknown): void {
    // An overdue deadline came before the failure. Applying it can run listeners that use the pool.
    if (typeof creation.recipient === 'object') creation.recipient.waiter.catchUp()
    this.#creating--
    const recipient = this.#detach(creation)
    if (recipient) {
      this.#expecting.delete(recipient)
      this.#pending--
      recipient.waiter.reject(error)
      recipient.waiter.release()
    }
    this.#supply()
  }

  /** Forgets settled work, even if a factory keeps its context, and returns its recipient. */
  #detach(supply: Supply<T>): Request<T> | undefined {
    const { recipient } = supply
    if (recipient === 'spare') this.#spare.delete(supply)
    supply.recipient = 'nobody'
    return typeof recipient === 'object' ? recipient : undefined
  }

  /** Routes a resource that needs no check to the first caller, idle storage or destruction. */
  #offer(resource: Resource<T>): Promise<void> {
    if (this.#closed) return this.#retire(resource)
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
    if (supply instanceof Supply) {
      this.#addSpare(supply)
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
    else if (supply instanceof Supply) {
      this.#expecting.delete(request)
      supply.stop(reason)
    } else {
      this.#reserved.delete(request)
      this.#leased--
      void this.#offer(supply)
    }
  }

  /** Whether a caller is waiting that has no resource reserved. */
  get #awaited(): boolean {
    return this.#expecting.first !== undefined || this.#unsupplied.first !== undefined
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
    if (resource.invalid) return this.#retire(resource)
    if (!this.#validate || this.#closed || !this.#awaited) return this.#offer(resource)
    // Checked even if every caller expects something else, because it could be ready first.
    void this.#check(new Validation(resource))
    this.#supply()
    return settled
  }

  async #retire({ value }: Resource<T>): Promise<void> {
    this.#destroying++
    try {
      // Awaiting even synchronous cleanup keeps the listeners and factory that run once the slot is
      // free out of the release.
      await (this.#destroy ? this.#destroy(value) : dispose(value))
      this.#destroying--
    } catch (error) {
      // A failed destruction might leave a live resource. Quarantine its slot.
      this.#destroying--
      this.#failures.push(error)
      return
    }
    this.#supply()
  }
}
