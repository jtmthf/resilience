import { Semaphore, type Permit } from '@resiliencejs/sync'
import {
  checkInteger,
  claim,
  interruptionOf,
  LinkedQueue,
  Waiter,
  whenReleased,
  type Linked,
} from '@resiliencejs/sync/internal'
import {
  GATE_CLOSED,
  NO_CAPACITY,
  TOO_MANY_WAITING,
  TOO_MUCH_WAITING,
  WAIT_EXPIRED,
  WEIGHT_EXCEEDED,
  type AdmissionRejection,
  type AdmissionResult,
} from './admission-result.js'
import { EventDelivery } from './event-delivery.js'
import type { GateEvent, GateSnapshot, GateTransitionType } from './gate-events.js'
import {
  waitingLimitsOf,
  weightOf,
  type AdmissionOptions,
  type GateOptions,
  type TryAcquireOptions,
  type WaitingLimits,
} from './gate-options.js'
import { MaxWaits, NO_WAIT, type FollowedOptions } from './max-wait.js'

/** A request that the gate has yet to decide, or whose permit is on its way. */
class Request implements Linked<Request> {
  readonly waiter: Waiter<AdmissionResult>
  readonly weight: number
  /** Reserved for the caller once the request is selected. An interruption or closure returns it. */
  permit: Permit | undefined = undefined
  previous: Request | undefined = undefined
  next: Request | undefined = undefined

  constructor(waiter: Waiter<AdmissionResult>, weight: number) {
    this.waiter = waiter
    this.weight = weight
  }
}

const settled = Promise.resolve()

/**
 * Decides whether work can start: it admits a request by giving it a {@link Permit}, lets it wait or
 * refuses it with a reason. Requests are admitted in the order they arrived, even if a later one
 * would fit sooner.
 *
 * Waiting requests stay here and take capacity only once their turn comes. See ADR 0032.
 */
export class Gate {
  readonly #semaphore: Semaphore
  readonly #limits: WaitingLimits
  readonly #maxWaits: MaxWaits<AdmissionRejection>
  readonly #events: EventDelivery<GateEvent> | undefined
  /** In arrival order. The first never fits in what is available. */
  readonly #line = new LinkedQueue<Request>()
  /** Requests whose permit is on its way. */
  readonly #selected = new LinkedQueue<Request>()
  #waiting = 0
  #waitingWeight = 0
  #active = 0
  #closed = false
  #isRollback = false

  /** @throws {TypeError | RangeError} if an option is invalid. */
  constructor({ concurrency, maxWaiting, time, onEvent }: GateOptions) {
    checkInteger(concurrency, { name: 'Concurrency', min: 1, max: Number.MAX_SAFE_INTEGER })
    if (onEvent !== undefined && typeof onEvent !== 'function') {
      throw new TypeError('Expected onEvent to be a function')
    }
    this.#limits = waitingLimitsOf(maxWaiting)
    this.#maxWaits = new MaxWaits(time, () => WAIT_EXPIRED)
    this.#events = onEvent && new EventDelivery(onEvent)
    this.#semaphore = new Semaphore(concurrency)
    whenReleased(this.#semaphore, () => this.#reclaim())
  }

  /** Whether the gate refuses every request. Permits that it gave out stay valid. */
  get closed(): boolean {
    return this.#closed
  }

  snapshot(): GateSnapshot {
    const { available, capacity, inUse } = this.#semaphore
    return {
      concurrency: capacity,
      available,
      active: this.#active,
      activeWeight: inUse,
      waiting: this.#waiting,
      waitingWeight: this.#waitingWeight,
      closed: this.#closed,
    }
  }

  /**
   * Admits the request at once or refuses it, also if it would fit but others wait.
   *
   * @throws {TypeError | RangeError} if the weight is not a positive safe integer.
   */
  tryAcquire(options?: TryAcquireOptions): AdmissionResult {
    return this.#conclude(this.#decide(weightOf(options)) ?? NO_CAPACITY)
  }

  /**
   * Admits the request once its weight fits and its turn comes, or refuses it. Either way the
   * promise fulfills. It rejects only
   *
   * - with the original reason if the request is interrupted first, or was before it started, even
   *   if the gate is closed or would admit it
   * - with an error if an option is invalid or the time source fails
   *
   * The caller owns the permit once the promise fulfills, even if an interruption follows before it
   * resumes. Until then, an interruption or {@link close} gives the capacity to others.
   */
  acquire(options?: AdmissionOptions): Promise<AdmissionResult> {
    try {
      const weight = weightOf(options)
      const followed = this.#maxWaits.start(options)
      // Reading the sources can run listeners that use the gate.
      const interruption = interruptionOf(options)
      if (interruption !== undefined) return Promise.reject(interruption.reason)
      const result = this.#decide(weight)
      if (result !== undefined) return Promise.resolve(this.#conclude(result))
      if (followed === NO_WAIT) return Promise.resolve(this.#conclude(WAIT_EXPIRED))
      const refusal = this.#refusalToWait(weight)
      if (refusal !== undefined) return Promise.resolve(this.#conclude(refusal))
      return this.#wait(weight, followed)
    } catch (error) {
      return Promise.reject(error)
    }
  }

  /**
   * Permanently refuses waiting and future requests as `closed`. Permits that were given out stay
   * valid until they are released. Repeated calls have no effect.
   */
  close(): void {
    if (this.#closed) return
    // Set first, because applying late interruptions can run listeners that use or close the gate.
    this.#closed = true
    for (const { waiter } of this.#requests()) waiter.catchUp()
    const ended = this.#requests()
    for (const request of ended) {
      this.#remove(request)
      request.waiter.resolve(() => GATE_CLOSED)
    }
    // Every request has ended before anyone hears of it.
    this.#publish('gate.closed')
    for (const { waiter } of ended) {
      this.#conclude(GATE_CLOSED)
      waiter.release()
    }
  }

  /** What can be decided about a request now, or undefined if it has to wait. */
  #decide(weight: number): AdmissionResult | undefined {
    if (this.#closed) return GATE_CLOSED
    if (weight > this.#semaphore.capacity) return WEIGHT_EXCEEDED
    if (this.#line.first !== undefined) return undefined
    const permit = claim(this.#semaphore, weight)
    if (permit === undefined) return undefined
    this.#active++
    return { kind: 'admitted', permit }
  }

  #refusalToWait(weight: number): AdmissionRejection | undefined {
    const { count, weight: maxWeight } = this.#limits
    if (count === 0) return NO_CAPACITY
    if (this.#waiting >= count) return TOO_MANY_WAITING
    return this.#waitingWeight + weight > maxWeight ? TOO_MUCH_WAITING : undefined
  }

  #wait(
    weight: number,
    options: FollowedOptions<AdmissionRejection> | undefined,
  ): Promise<AdmissionResult> {
    // An interruption during construction has no request to withdraw yet.
    let request: Request | undefined = undefined
    const waiter = new Waiter<AdmissionResult>(options, () => {
      if (request !== undefined) this.#withdraw(request, options?.limit?.expired)
    })
    // Following the sources runs the caller's clock, which can use the gate or take longer than the request has.
    if (waiter.catchUp()) {
      if (options?.limit?.expired === true) this.#conclude(WAIT_EXPIRED)
      return waiter.promise
    }
    // The first look can be outdated by now.
    const result = this.#decide(weight) ?? this.#refusalToWait(weight)
    if (result !== undefined) {
      waiter.resolve(() => result)
      this.#conclude(result)
      waiter.release()
      return waiter.promise
    }
    request = new Request(waiter, weight)
    this.#line.push(request)
    this.#waiting++
    this.#waitingWeight += weight
    this.#publish('request.waiting')
    return waiter.promise
  }

  /** Takes an interrupted request out and offers the capacity it held or blocked to those behind it. */
  #withdraw(request: Request, expired = false): void {
    this.#remove(request)
    this.#select()
    if (expired) this.#conclude(WAIT_EXPIRED)
    else this.#publish('request.interrupted')
  }

  #remove(request: Request): void {
    const { permit } = request
    if (permit === undefined) {
      this.#leaveLine(request)
      return
    }
    this.#selected.delete(request)
    // Nobody received this permit, so observers should not hear of its release. No other code runs meanwhile.
    this.#isRollback = true
    permit.release()
    this.#isRollback = false
  }

  #leaveLine(request: Request): void {
    this.#line.delete(request)
    this.#waiting--
    this.#waitingWeight -= request.weight
  }

  /** Runs in the turn of each release. */
  #reclaim(): void {
    this.#active--
    this.#select()
    if (!this.#isRollback) this.#publish('permit.released')
  }

  /** Reserves capacity for waiting requests in arrival order, stopping at the first that does not fit. */
  #select(): void {
    if (this.#closed) return
    for (let request = this.#line.first; request !== undefined; request = this.#line.first) {
      const permit = claim(this.#semaphore, request.weight)
      if (permit === undefined) return
      this.#leaveLine(request)
      this.#active++
      request.permit = permit
      this.#selected.push(request)
      this.#admitSoon(request, permit)
    }
  }

  /** The last interruption check can run listeners, so it must not happen inside a release. */
  #admitSoon(request: Request, permit: Permit): void {
    void settled.then(() => this.#admit(request, permit))
  }

  /** Transfers ownership unless an interruption or closure ended the request first. */
  #admit(request: Request, permit: Permit): void {
    const { waiter } = request
    if (waiter.catchUp()) return
    this.#selected.delete(request)
    const result: AdmissionResult = { kind: 'admitted', permit }
    waiter.resolve(() => result)
    this.#conclude(result)
    waiter.release()
  }

  /** Every request that has yet to end, in arrival order. */
  #requests(): Request[] {
    return [...this.#selected.toArray(), ...this.#line.toArray()]
  }

  /** Reports a decision to observers and returns it. */
  #conclude(result: AdmissionResult): AdmissionResult {
    if (this.#events === undefined) return result
    if (result.kind === 'admitted') this.#publish('request.admitted')
    else {
      const { reason } = result
      this.#events.publish({ type: 'request.rejected', reason, ...this.snapshot() })
    }
    return result
  }

  #publish(type: GateTransitionType): void {
    this.#events?.publish({ type, ...this.snapshot() })
  }
}
