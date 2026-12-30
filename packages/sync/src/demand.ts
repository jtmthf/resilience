import type { ClosedError } from './errors.js'
import type { IdleResources, Resource } from './idle-resources.js'
import { LinkedQueue } from './linked-queue.js'
import { Creation, Supply, Validation, type Request } from './supply.js'

/**
 * The callers waiting for a pool and the unfinished work meant for them. Runs no callbacks, so its
 * methods never see a change halfway through.
 */
export class Demand<T> {
  // Callers in arrival order: those with a reserved resource, then a supply, then neither. A supply
  // always goes to the first caller without one, so each queue follows the one before it.
  #reserved = new LinkedQueue<Request<T>>()
  #expecting = new LinkedQueue<Request<T>>()
  #unsupplied = new LinkedQueue<Request<T>>()
  /** Unfinished work that no caller expects, checks before creations. */
  #spare = new LinkedQueue<Supply<T>>()
  #size = 0

  /** Callers that have yet to become borrowers, including those with a resource reserved. */
  get size(): number {
    return this.#size
  }

  /** The caller who gets the next resource. */
  get first(): Request<T> | undefined {
    return this.#expecting.first ?? this.#unsupplied.first
  }

  get firstUnsupplied(): Request<T> | undefined {
    return this.#unsupplied.first
  }

  get firstSpare(): Supply<T> | undefined {
    return this.#spare.first
  }

  /** Every request that has yet to end, in arrival order. */
  get requests(): readonly Request<T>[] {
    return [
      ...this.#reserved.toArray(),
      ...this.#expecting.toArray(),
      ...this.#unsupplied.toArray(),
    ]
  }

  add(request: Request<T>): void {
    this.#unsupplied.push(request)
    this.#size++
  }

  /** Makes work available to the next caller without any. */
  addSpare(supply: Supply<T>): void {
    supply.recipient = 'spare'
    if (supply instanceof Validation) this.#spare.prepend(supply)
    else this.#spare.push(supply)
  }

  /** Means new or spare work for the first caller without any. */
  assign(supply: Supply<T>, request: Request<T>): void {
    if (this.#spare.first === supply) this.#spare.delete(supply)
    this.#unsupplied.delete(request)
    this.#expecting.push(request)
    request.supply = supply
    supply.recipient = request
  }

  /** Forgets settled work, even if a factory keeps its context, and returns its recipient. */
  settle(supply: Supply<T>): Request<T> | undefined {
    const { recipient } = supply
    if (recipient === 'spare') this.#spare.delete(supply)
    supply.recipient = 'nobody'
    return typeof recipient === 'object' ? recipient : undefined
  }

  /**
   * Keeps a caller waiting after the resource meant for it is discarded. It takes over the work
   * meant for the last caller with any, who waits for a new supply instead, so the queues stay in
   * order.
   */
  discard(recipient: Request<T>): void {
    const { last } = this.#expecting
    this.#handOver({ from: last, to: recipient })
    if (last === undefined) return
    this.#expecting.delete(last)
    this.#unsupplied.prepend(last)
  }

  /**
   * Reserves the resource for the first caller. If it was meant for a later caller, that
   * caller inherits the first caller's work. Only report spare work when this offer frees it.
   */
  offer(
    resource: Resource<T>,
    recipient: Request<T> | undefined,
  ): Request<T> | { readonly reservedWithSpare: Request<T> } | undefined {
    const request = this.first
    if (!request) return undefined
    if (recipient) this.#handOver({ from: this.#expecting.first, to: recipient })
    // The first caller expecting work might have just handed it over, so its supply cannot say which.
    const queue = this.#expecting.first === request ? this.#expecting : this.#unsupplied
    queue.delete(request)
    const { supply } = request
    request.supply = resource
    this.#reserved.push(request)
    // A listener can release a lease while the caller's work settles, and settled work is no use to anyone.
    if (!(supply instanceof Supply) || supply.recipient === 'nobody') return request
    this.addSpare(supply)
    return { reservedWithSpare: request }
  }

  /** Forgets a request that has ended. */
  delete(request: Request<T>): void {
    const { supply } = request
    if (supply === undefined) this.#unsupplied.delete(request)
    else if (supply instanceof Supply) this.#expecting.delete(request)
    else this.#reserved.delete(request)
    this.#size--
  }

  /** Forgets every request and all spare work, and returns that work. */
  clear(): readonly Supply<T>[] {
    const spare = this.#spare.toArray()
    this.#reserved = new LinkedQueue()
    this.#expecting = new LinkedQueue()
    this.#unsupplied = new LinkedQueue()
    this.#spare = new LinkedQueue()
    this.#size = 0
    return spare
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
}

/**
 * Ends every request of a closed pool: catches late interruptions up first, rejects and releases the
 * waiters, and stops unfinished supplies. Returns reserved resources for the pool to retire.
 */
export function endDemand<T>(
  demand: Demand<T>,
  createError: () => ClosedError,
): readonly Resource<T>[] {
  for (const { waiter } of demand.requests) waiter.catchUp()
  const { requests } = demand
  const unfinished = [...demand.clear()]
  const reserved: Resource<T>[] = []
  for (const { supply } of requests) {
    if (supply instanceof Supply) unfinished.push(supply)
    else if (supply !== undefined) reserved.push(supply)
  }
  // Capturing the stack of an error costs more than the rest of an idle pool's closure.
  if (requests.length === 0 && unfinished.length === 0) return reserved
  const error = createError()
  for (const { waiter } of requests) waiter.reject(error)
  for (const { waiter } of requests) waiter.release()
  for (const supply of unfinished) supply.stop(error)
  return reserved
}

/** Hooks the pool supplies for a supply pass, so one object serves the whole pass. */
export interface SupplyPass<T> {
  readonly demand: Demand<T>
  readonly idle: IdleResources<T>
  readonly validate: boolean
  readonly room: () => boolean
  readonly check: (candidate: Resource<T>) => void
  readonly start: (creation: Creation<T>) => void
}

/** Supplies or interrupts the first caller without a supply. Returns false if it must wait. */
export function supplyFirst<T>({
  demand,
  idle,
  validate,
  room,
  check,
  start,
}: SupplyPass<T>): boolean {
  const request = demand.firstUnsupplied
  if (request === undefined) return false
  const spare = demand.firstSpare
  // Without validation, nobody waits beside an idle resource.
  if (validate && !(spare instanceof Validation) && idle.count > 0) {
    // A check would be wasted on a caller whose deadline has passed.
    if (request.waiter.catchUp()) return true
    const candidate = idle.take()
    if (candidate !== undefined) {
      if (candidate !== 'expired') check(candidate)
      // Destroying an expired resource or cancelling the idle timer can change who is first.
      idle.disarmIfEmpty()
      return true
    }
  }
  if (spare) {
    // An overdue caller must not capture work that could serve the next one.
    if (request.waiter.catchUp()) return true
    demand.assign(spare, request)
    return true
  }
  if (!room()) return false
  // A creation for a caller whose deadline has passed would only hold up the next one.
  if (request.waiter.catchUp()) return true
  const creation = new Creation<T>()
  demand.assign(creation, request)
  start(creation)
  return true
}
