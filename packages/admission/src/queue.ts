import type { WaitOptions } from '@resiliencejs/sync'
import {
  checkInteger,
  interruptionOf,
  LinkedQueue,
  Waiter,
  type DisposalHook,
  type Linked,
} from '@resiliencejs/sync/internal'
import { boundsOf, type QueueBoundOptions, type QueueBounds } from './bounds.js'
import { WaiterLimitError } from './errors.js'
import {
  QueueEvents,
  type QueueEventHandler,
  type QueueSnapshot,
  type QueueTransitionType,
} from './events.js'
import type { AcceptedItem, DequeuedItem, DequeueResult, EnqueueResult } from './results.js'
import {
  closedError,
  DEQUEUE,
  DONE,
  Iteration,
  Producer,
  ReceiverWait,
  type Consumer,
  type EndCause,
  type Receiver,
  type Side,
  type Wait,
  type Weighed,
} from './waits.js'

/** Why the queue gave up a value. */
export type DiscardReason = 'disposed'

export interface QueueOptions<T> extends QueueBoundOptions {
  /**
   * What a value counts towards `capacity.weight`, a positive safe integer.
   * Called once per enqueue, before the queue decides anything. If it throws,
   * so does the enqueue. Every value weighs 1 by default.
   */
  readonly weight?: ((value: T) => number) | undefined
  /**
   * Receives each transition synchronously, after it took effect. Failures are
   * ignored. The queue creates no events without it.
   */
  readonly onEvent?: QueueEventHandler | undefined
  /**
   * Receives each discarded value once and owns it from then on, for example to
   * save it or release its resources. Without it, discarded values are dropped.
   *
   * It runs once the queue has finished the change that discarded the value. If
   * it throws or returns a promise that rejects, `onEvent` receives a
   * `discard.failed` event and nothing else is affected.
   */
  readonly onDiscard?: ((value: T, reason: DiscardReason) => unknown) | undefined
}

interface Item<T> extends Weighed<T>, Linked<Item<T>> {}

/** Takes values as they are requested. It can be used in one `for await` loop or by hand. */
export interface QueueIterator<T> extends AsyncIterableIterator<T, undefined, void> {
  next(): Promise<IteratorResult<T, undefined>>
  /** Leaves the queue. Pending requests end as `done` without taking a value. */
  return(): Promise<IteratorResult<T, undefined>>
  [Symbol.asyncIterator](): QueueIterator<T>
}

const ACCEPTED: AcceptedItem = Object.freeze({ kind: 'accepted' })
const FULL: EnqueueResult = Object.freeze({ kind: 'full' })
const EMPTY: DequeueResult<never> = Object.freeze({ kind: 'empty' })
const CLOSED: DequeueResult<never> = Object.freeze({ kind: 'closed' })

/**
 * Hands values from producers to consumers, each to exactly one. Values leave in
 * the order they were enqueued and consumers are served in the order they
 * arrived. A `capacity` bounds what the queue holds. Producers then wait for
 * space in the order they arrived, even if a later value would fit sooner.
 *
 * {@link close} lets consumers finish the buffered values. {@link dispose}
 * discards them, also at the end of a `using` block.
 */
// The static block installs the disposal hook even for consumers without its declarations.
/* oxlint-disable typescript/no-unsafe-declaration-merging */
// oxlint-disable-next-line no-unused-vars -- must match the class type parameter
export interface Queue<T> extends DisposalHook {}
export class Queue<T> {
  /* oxlint-enable typescript/no-unsafe-declaration-merging */
  static {
    this.prototype[Symbol.dispose] = function dispose(this: Queue<unknown>): void {
      this.dispose()
    }
  }

  #items = new LinkedQueue<Item<T>>()
  readonly #producers = new LinkedQueue<Producer<T>>()
  readonly #consumers = new LinkedQueue<Consumer<T>>()
  readonly #bounds: QueueBounds
  readonly #weight: QueueOptions<T>['weight']
  readonly #events: QueueEvents | undefined
  readonly #onDiscard: QueueOptions<T>['onDiscard']
  #state: 'open' | 'closed' | 'disposed' = 'open'
  #buffered = 0
  #bufferedWeight = 0
  #waitingProducers = 0
  #waitingConsumers = 0
  #delivering = false

  constructor(options: QueueOptions<T> = {}) {
    const { onDiscard, onEvent, weight } = options
    this.#bounds = boundsOf(options)
    if (weight !== undefined && typeof weight !== 'function') {
      throw new TypeError('Expected weight to be a function')
    }
    this.#weight = weight
    if (onDiscard !== undefined && typeof onDiscard !== 'function') {
      throw new TypeError('Expected onDiscard to be a function')
    }
    this.#onDiscard = onDiscard
    if (onEvent === undefined) return
    if (typeof onEvent !== 'function') throw new TypeError('Expected onEvent to be a function')
    this.#events = new QueueEvents(onEvent)
  }

  /** Whether the queue refuses new values. Those still buffered can be dequeued. */
  get closed(): boolean {
    return this.#state !== 'open'
  }

  snapshot(): QueueSnapshot {
    return {
      buffered: this.#buffered,
      bufferedWeight: this.#bufferedWeight,
      waitingProducers: this.#waitingProducers,
      waitingConsumers: this.#waitingConsumers,
      closed: this.closed,
    }
  }

  /**
   * Permanently refuses new values, including those of waiting producers, who
   * keep them. Consumers still receive the buffered ones, and then pending and future waits reject with a {@link ClosedError}.
   * Repeated calls have no effect.
   */
  close(): void {
    if (this.closed) return
    this.#state = 'closed'
    this.#publish('queue.closed')
    this.#deliver()
  }

  /**
   * Closes the queue, ends every wait with a {@link ClosedError} and passes each
   * buffered value to `onDiscard`. Has no effect on a queue that is disposed, or
   * closed with nothing left to deliver.
   */
  dispose(): void {
    if (this.#state === 'disposed' || this.#exhausted) return
    this.#state = 'disposed'
    const discarded = this.#items
    this.#items = new LinkedQueue()
    this.#buffered = 0
    this.#bufferedWeight = 0
    this.#publish('queue.disposed')
    // A delivery in progress would end the waits only after the values were handled.
    this.#endWaits([...this.#producers.toArray(), ...this.#consumers.toArray()])
    for (let item = discarded.first; item !== undefined; item = discarded.first) {
      discarded.delete(item)
      this.#discard(item.value)
    }
  }

  /**
   * Gives the value to the queue at once, which passes it to the longest
   * waiting consumer. Reports `full` if it does not fit or earlier producers
   * still wait. The caller keeps the value then, and if this throws.
   *
   * @throws {ClosedError} if the queue is closed.
   * @throws {RangeError} if the value weighs more than the queue can ever hold.
   */
  tryEnqueue(value: T): EnqueueResult {
    return this.#offer(value, this.#weigh(value)) ? ACCEPTED : FULL
  }

  /**
   * Gives the value to the queue once it fits and this caller's turn comes.
   * The caller keeps the value if this rejects:
   *
   * - with the original reason if the wait is interrupted first, or was before it started
   * - with a {@link ClosedError} if the queue is closed first
   * - with a {@link WaiterLimitError} if too many producers already wait
   * - with a `RangeError` if the value weighs more than the queue can ever hold
   *
   * The queue owns the value once the promise fulfills, even if an
   * interruption follows before the caller resumes.
   */
  enqueue(value: T, options?: WaitOptions): Promise<AcceptedItem> {
    try {
      const weight = this.#weigh(value)
      const interruption = interruptionOf(options)
      if (interruption !== undefined) return Promise.reject(interruption.reason)
      if (this.#offer(value, weight)) return Promise.resolve(ACCEPTED)
      if (this.#crowded('producer')) return Promise.reject(this.#refuse('producer'))
      return this.#waitForSpace({ value, weight }, options)
    } catch (error) {
      // The queue is closed, the weight or sources are invalid or the clock behind the scope's deadline failed.
      return Promise.reject(error)
    }
  }

  /**
   * Takes the oldest value at once. Reports `empty` if there is none or earlier
   * consumers still wait, and `closed` once the queue is closed and has none left.
   */
  tryDequeue(): DequeueResult<T> {
    const item = this.#take()
    if (item !== undefined) return DEQUEUE.item(item.value)
    return this.#exhausted ? CLOSED : EMPTY
  }

  /**
   * Fulfills with the oldest value once this caller's turn comes. Rejects with
   * the original reason if the wait is interrupted first, or was before it
   * started, and the value stays available to other consumers. Rejects with a
   * {@link ClosedError} once the queue is closed and has no values left, and
   * with a {@link WaiterLimitError} if too many consumers already wait.
   *
   * The caller owns the value once the promise fulfills, even if an
   * interruption follows before it resumes.
   */
  dequeue(options?: WaitOptions): Promise<DequeuedItem<T>> {
    return this.#receive<DequeuedItem<T>>(options, DEQUEUE)
  }

  /** Iterates like {@link items} without options. */
  [Symbol.asyncIterator](): QueueIterator<T> {
    return this.items()
  }

  /**
   * Dequeues a value for each turn of a `for await` loop, which ends once the
   * queue is closed and has no values left. The loop throws the original reason
   * if a wait is interrupted, and a {@link ClosedError} if the queue is disposed
   * before it was closed and had delivered every value.
   *
   * Leaving the loop does not affect the queue or its other consumers. The loop
   * owns the value of the turn it leaves.
   */
  items(options?: WaitOptions): QueueIterator<T> {
    const iteration = new Iteration<T>()
    return {
      next: () => this.#receive(options, iteration),
      return: (): Promise<typeof DONE> => {
        this.#leave(iteration)
        return Promise.resolve(DONE)
      },
      [Symbol.asyncIterator](): QueueIterator<T> {
        return this
      },
    }
  }

  /** Whether no value is left and none can follow. Nothing can change this. */
  get #exhausted(): boolean {
    return this.closed && this.#items.first === undefined
  }

  #receive<Result>(
    options: WaitOptions | undefined,
    receiver: Receiver<T, Result>,
  ): Promise<Result> {
    try {
      if (receiver.left !== undefined) return Promise.resolve(receiver.left)
      const interruption = interruptionOf(options)
      // Reading the sources can run listeners that make the caller leave.
      if (receiver.left !== undefined) return Promise.resolve(receiver.left)
      if (interruption !== undefined) return Promise.reject(interruption.reason)
      const item = this.#take()
      if (item !== undefined) return Promise.resolve(receiver.item(item.value))
      if (!this.#exhausted) {
        if (this.#crowded('consumer')) return Promise.reject(this.#refuse('consumer'))
        return this.#wait(options, receiver)
      }
      const { exhausted } = receiver
      return exhausted === undefined || this.#state === 'disposed'
        ? Promise.reject(closedError())
        : Promise.resolve(exhausted)
    } catch (error) {
      return Promise.reject(error)
    }
  }

  /** @throws {RangeError} if the weight is invalid or could never fit. */
  #weigh(value: T): number {
    const weigh = this.#weight
    if (weigh === undefined) return 1
    const weight = weigh(value)
    const max = Math.min(this.#bounds.weight, Number.MAX_SAFE_INTEGER)
    checkInteger(weight, { name: 'Weight', min: 1, max })
    return weight
  }

  #fits(weight: number): boolean {
    const { count, weight: maxWeight } = this.#bounds
    return this.#buffered < count && this.#bufferedWeight + weight <= maxWeight
  }

  /** Accepts the value if that needs no wait. */
  #offer(value: T, weight: number): boolean {
    if (this.closed) throw closedError()
    if (this.#producers.first !== undefined || !this.#fits(weight)) return false
    this.#addItem(value, weight)
    this.#publish('item.enqueued')
    this.#deliver()
    return true
  }

  /** Whether nobody else can start to wait on this side. */
  #crowded(side: Side): boolean {
    return side === 'producer'
      ? this.#waitingProducers >= this.#bounds.producers
      : this.#waitingConsumers >= this.#bounds.consumers
  }

  /** Reports a caller that would exceed the limit and returns the reason to reject it with. */
  #refuse(side: Side): WaiterLimitError {
    this.#publish(`${side}.refused`)
    const limit = side === 'producer' ? this.#bounds.producers : this.#bounds.consumers
    return new WaiterLimitError(`Too many ${side}s are already waiting (limit: ${limit})`)
  }

  #waitForSpace(offer: Weighed<T>, options: WaitOptions | undefined): Promise<AcceptedItem> {
    // An interruption during construction has no producer to withdraw yet.
    let producer: Producer<T> | undefined = undefined
    const waiter = new Waiter<AcceptedItem>(options, () => {
      if (producer === undefined) return
      this.#removeWait(producer)
      this.#publish('producer.interrupted')
      // The value of the next producer can be lighter.
      this.#deliver()
    })
    if (waiter.ended) return waiter.promise
    // Following the sources reads the caller's clock, which can have used the queue meanwhile.
    if (this.closed || this.#crowded('producer')) {
      waiter.reject(this.closed ? closedError() : this.#refuse('producer'))
      waiter.release()
      return waiter.promise
    }
    producer = new Producer(waiter, offer)
    this.#producers.push(producer)
    this.#waitingProducers++
    this.#publish('producer.waiting')
    this.#deliver()
    return waiter.promise
  }

  #take(): Item<T> | undefined {
    const item = this.#items.first
    // While values are being delivered, those left are for the consumers that already wait.
    if (item === undefined || this.#consumers.first !== undefined) return undefined
    this.#removeItem(item)
    this.#publish('item.dequeued')
    if (this.#producers.first !== undefined) this.#deliver()
    return item
  }

  #wait<Result>(options: WaitOptions | undefined, receiver: Receiver<T, Result>): Promise<Result> {
    // An interruption during construction has no consumer to withdraw yet.
    let consumer: Consumer<T> | undefined = undefined
    const waiter = new Waiter<Result>(options, () => {
      if (consumer === undefined) return
      this.#removeWait(consumer)
      this.#publish('consumer.interrupted')
    })
    if (waiter.ended) return waiter.promise
    // Following the sources reads the caller's clock, which can have used the queue meanwhile.
    const { left } = receiver
    if (left !== undefined) {
      waiter.resolve(() => left)
      waiter.release()
      return waiter.promise
    }
    if (this.#crowded('consumer')) {
      waiter.reject(this.#refuse('consumer'))
      waiter.release()
      return waiter.promise
    }
    consumer = new ReceiverWait(waiter, receiver)
    this.#consumers.push(consumer)
    consumer.siblings?.add(consumer)
    this.#waitingConsumers++
    this.#publish('consumer.waiting')
    this.#deliver()
    return waiter.promise
  }

  #leave(iteration: Iteration<T>): void {
    iteration.left = DONE
    this.#endTogether([...iteration.waiting], 'left')
  }

  /**
   * Passes values to waiting consumers and accepts those of waiting producers
   * until neither can continue. Once the queue is closed, ends the waits that
   * nothing can satisfy. Catching up removes a caller whose interruption came
   * first, and its listeners can use this queue. They leave deliveries to the
   * loop in progress, which starts each turn from the queue as it then is, so
   * that they never nest.
   */
  #deliver(): void {
    if (this.#delivering) return
    this.#delivering = true
    try {
      while (this.#advance());
    } finally {
      this.#delivering = false
    }
  }

  /** Takes one step of a delivery, or returns false if there is none to take. */
  #advance(): boolean {
    const item = this.#items.first
    const consumer = this.#consumers.first
    const producer = this.#producers.first
    if (producer !== undefined && this.closed) this.#endWaits(this.#producers.toArray())
    else if (consumer !== undefined && item !== undefined) this.#handOver(item, consumer)
    else if (consumer !== undefined && this.closed) this.#endWaits(this.#consumers.toArray())
    else if (producer !== undefined && this.#fits(producer.weight)) this.#accept(producer)
    else return false
    return true
  }

  #handOver(item: Item<T>, consumer: Consumer<T>): void {
    const { waiter } = consumer
    // The value stays in the queue until the consumer is sure to receive it.
    if (waiter.catchUp()) return
    this.#removeItem(item)
    this.#removeWait(consumer)
    consumer.give(item.value)
    this.#publish('item.dequeued')
    waiter.release()
  }

  #accept(producer: Producer<T>): void {
    const { waiter, value, weight } = producer
    // Catching up reads the caller's clock, which can close the queue without ending the wait.
    if (waiter.catchUp() || this.closed) return
    this.#removeWait(producer)
    this.#addItem(value, weight)
    waiter.resolve(() => ACCEPTED)
    this.#publish('item.enqueued')
    waiter.release()
  }

  /**
   * Ends waits that a closed queue cannot satisfy. Catching up can run listeners
   * that end some of them first, even through this method.
   */
  #endWaits(waits: readonly Wait<T>[]): void {
    for (const { waiter } of waits) waiter.catchUp()
    const pending = waits.filter(({ waiter }) => !waiter.ended)
    this.#endTogether(pending, this.#state === 'disposed' ? 'disposed' : 'exhausted')
  }

  /** Removes all the waits before observers run, because the queue cannot serve an ended one. */
  #endTogether(waits: readonly Wait<T>[], cause: EndCause): void {
    for (const wait of waits) {
      this.#removeWait(wait)
      wait.end(cause)
    }
    for (const { side, waiter } of waits) {
      this.#publish(cause === 'left' ? `${side}.interrupted` : `${side}.closed`)
      waiter.release()
    }
  }

  #discard(value: T): void {
    this.#publish('item.discarded')
    const onDiscard = this.#onDiscard
    if (onDiscard === undefined) return
    try {
      const returned = onDiscard(value, 'disposed')
      if (returned === undefined) return
      void Promise.resolve(returned).catch((error: unknown) => this.#reportDiscardFailure(error))
    } catch (error) {
      this.#reportDiscardFailure(error)
    }
  }

  #addItem(value: T, weight: number): void {
    this.#items.push({ value, weight, previous: undefined, next: undefined })
    this.#buffered++
    this.#bufferedWeight += weight
  }

  #removeItem(item: Item<T>): void {
    this.#items.delete(item)
    this.#buffered--
    this.#bufferedWeight -= item.weight
  }

  #removeWait(wait: Wait<T>): void {
    if (wait.side === 'producer') {
      this.#producers.delete(wait)
      this.#waitingProducers--
      return
    }
    this.#consumers.delete(wait)
    wait.siblings?.delete(wait)
    this.#waitingConsumers--
  }

  #publish(type: QueueTransitionType): void {
    // Spreading a snapshot would make each event noticeably slower.
    this.#events?.publish({
      type,
      buffered: this.#buffered,
      bufferedWeight: this.#bufferedWeight,
      waitingProducers: this.#waitingProducers,
      waitingConsumers: this.#waitingConsumers,
      closed: this.closed,
    })
  }

  #reportDiscardFailure(error: unknown): void {
    this.#events?.publish({ type: 'discard.failed', error, ...this.snapshot() })
  }
}
