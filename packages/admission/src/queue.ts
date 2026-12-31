import type { WaitOptions } from '@resiliencejs/sync'
import {
  checkInteger,
  interruptionOf,
  Waiter,
  type DisposalHook,
} from '@resiliencejs/sync/internal'
import { boundsOf, type QueueBoundOptions, type QueueBounds } from './bounds.js'
import { Delivery } from './delivery.js'
import type { WaiterLimitError } from './errors.js'
import {
  QueueEvents,
  type QueueEventHandler,
  type QueueSnapshot,
  type QueueTransitionType,
} from './events.js'
import { ItemBuffer, type Item } from './item-buffer.js'
import type { AcceptedItem, DequeuedItem, DequeueResult, EnqueueResult } from './results.js'
import { Search, type Interruption } from './search.js'
import {
  closedError,
  DEQUEUE,
  DONE,
  Iteration,
  Producer,
  ReceiverWait,
  WaitingLine,
  type Consumer,
  type EndCause,
  type Receiver,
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
 * With a `capacity.count` of zero, the queue never owns a value. Producers hand
 * theirs straight to consumers, and either side waits for the other.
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

  #buffer: ItemBuffer<T>
  readonly #producers: WaitingLine<Producer<T>>
  readonly #consumers: WaitingLine<Consumer<T>>
  readonly #bounds: QueueBounds
  readonly #weight: QueueOptions<T>['weight']
  readonly #events: QueueEvents | undefined
  readonly #onDiscard: QueueOptions<T>['onDiscard']
  #state: 'open' | 'closed' | 'disposed' = 'open'
  readonly #delivery = new Delivery(() => this.#advance())

  constructor(options: QueueOptions<T> = {}) {
    const { onDiscard, onEvent, weight } = options
    this.#bounds = boundsOf(options)
    this.#buffer = new ItemBuffer(this.#bounds)
    this.#producers = new WaitingLine('producer', this.#bounds.producers)
    this.#consumers = new WaitingLine('consumer', this.#bounds.consumers)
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
      buffered: this.#buffer.count,
      bufferedWeight: this.#buffer.weight,
      waitingProducers: this.#producers.length,
      waitingConsumers: this.#consumers.length,
      closed: this.closed,
    }
  }

  /**
   * Permanently refuses new values, including those of waiting producers, who
   * keep them. Consumers still receive the buffered ones, and then pending and
   * future waits reject with a {@link ClosedError}. Repeated calls have no effect.
   */
  close(): void {
    if (this.closed) return
    this.#state = 'closed'
    // A delivery in progress would end the waits only later, when an interruption could come first.
    this.#delivery.run(() => this.#endCalls('queue.closed'))
  }

  /**
   * Closes the queue, ends every wait with a {@link ClosedError} and passes each
   * buffered value to `onDiscard`. Has no effect on a queue that is disposed, or
   * closed with nothing left to deliver.
   */
  dispose(): void {
    if (this.#state === 'disposed' || this.#exhausted) return
    this.#state = 'disposed'
    const discarded = this.#buffer
    this.#buffer = new ItemBuffer(this.#bounds)
    // A delivery in progress would end the waits only after the values were handled.
    this.#delivery.run(() => this.#endCalls('queue.disposed'))
    for (let item = discarded.first; item !== undefined; item = discarded.first) {
      discarded.delete(item)
      this.#discard(item.value)
    }
  }

  /**
   * Gives the value to the queue at once, which passes it to the longest
   * waiting consumer. Reports `full` if it does not fit or earlier producers
   * still wait. A queue without a buffer is full unless a consumer waits. The
   * caller keeps the value then, and if this throws.
   *
   * @throws {ClosedError} if the queue is closed.
   * @throws {RangeError} if the value weighs more than the queue can ever hold.
   */
  tryEnqueue(value: T): EnqueueResult {
    if (this.#offer(value, this.#weigh(value)) || this.#offerDirectly(value) === 'accepted') {
      return ACCEPTED
    }
    // Looking for a consumer can have run listeners that closed the queue.
    if (this.closed) throw closedError()
    return FULL
  }

  /**
   * Gives the value to the queue once it fits and this caller's turn comes. If
   * the queue has no buffer, that is when a consumer takes the value.
   * The caller keeps the value if this rejects:
   *
   * - with the original reason if the wait is interrupted first, or was before it started
   * - with a {@link ClosedError} if the queue is closed first
   * - with a {@link WaiterLimitError} if too many producers already wait
   * - with a `RangeError` if the value weighs more than the queue can ever hold
   *
   * The queue, or the consumer that took it, owns the value once the promise
   * fulfills, even if an interruption follows before the caller resumes.
   */
  enqueue(value: T, options?: WaitOptions): Promise<AcceptedItem> {
    try {
      const weight = this.#weigh(value)
      const interruption = interruptionOf(options)
      if (interruption !== undefined) return Promise.reject(interruption.reason)
      if (this.#offer(value, weight)) return Promise.resolve(ACCEPTED)
      const offered = this.#offerDirectly(value, options)
      if (offered === 'accepted') return Promise.resolve(ACCEPTED)
      if (offered !== undefined) return Promise.reject(offered.reason)
      if (this.closed) return Promise.reject(closedError())
      if (this.#producers.full) return Promise.reject(this.#refuse(this.#producers))
      return this.#waitForSpace({ value, weight }, options)
    } catch (error) {
      // The queue is closed, the weight or sources are invalid or the clock behind the scope's deadline failed.
      return Promise.reject(error)
    }
  }

  /**
   * Takes the oldest value at once, or that of the longest waiting producer if
   * the queue has no buffer. Reports `empty` if there is none or earlier
   * consumers still wait, and `closed` once the queue is closed and has none left.
   */
  tryDequeue(): DequeueResult<T> {
    const taken = this.#take()
    if (taken !== undefined && 'value' in taken) return DEQUEUE.item(taken.value)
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

  /** Whether producers hand values straight to consumers, because the queue has no buffer. */
  get #direct(): boolean {
    return this.#bounds.count === 0
  }

  /** Whether no value is left and none can follow. Nothing can change this. */
  get #exhausted(): boolean {
    return this.closed && this.#buffer.first === undefined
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
      const taken = this.#take(receiver, options)
      if (taken !== undefined && 'value' in taken) {
        return Promise.resolve(receiver.item(taken.value))
      }
      // Looking for a producer can run listeners too.
      if (receiver.left !== undefined) return Promise.resolve(receiver.left)
      if (taken !== undefined) return Promise.reject(taken.reason)
      if (!this.#exhausted) {
        if (this.#consumers.full) return Promise.reject(this.#refuse(this.#consumers))
        return this.#waitForValue(options, receiver)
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

  /** Accepts the value if that needs no wait. */
  #offer(value: T, weight: number): boolean {
    if (this.closed) throw closedError()
    if (this.#producers.first !== undefined || !this.#buffer.fits(weight)) return false
    this.#buffer.push(value, weight)
    this.#publish('item.enqueued')
    this.#delivery.run()
    return true
  }

  /** Hands the value to a waiting consumer if the queue has no buffer, or returns what interrupted that. */
  #offerDirectly(value: T, options?: WaitOptions): 'accepted' | Interruption | undefined {
    if (!this.#direct || this.#producers.first !== undefined) return undefined
    if (!this.#delivery.canMeet(this.#consumers)) return undefined
    const search = new Search<Consumer<T>>((consumer) => this.#pass(value, { consumer }), options)
    const consumer = this.#delivery.meet(this.#consumers, search)
    return consumer === undefined ? search.interruption : 'accepted'
  }

  /** Reports a caller that would exceed the limit and returns the reason to reject it with. */
  #refuse(line: WaitingLine<Producer<T>> | WaitingLine<Consumer<T>>): WaiterLimitError {
    this.#publish(`${line.side}.refused`)
    return line.limitError()
  }

  #waitForSpace(offer: Weighed<T>, options: WaitOptions | undefined): Promise<AcceptedItem> {
    // An interruption during construction has no producer to withdraw yet.
    let producer: Producer<T> | undefined = undefined
    const waiter = new Waiter<AcceptedItem>(options, () => {
      if (producer === undefined) return
      this.#removeWait(producer)
      this.#publish('producer.interrupted')
      // The value of the next producer can be lighter.
      this.#delivery.run()
    })
    if (waiter.ended) return waiter.promise
    // Following the sources reads the caller's clock, which can have used the queue meanwhile.
    if (this.closed || this.#producers.full) {
      waiter.reject(this.closed ? closedError() : this.#refuse(this.#producers))
      waiter.release()
      return waiter.promise
    }
    producer = new Producer(waiter, offer)
    this.#producers.push(producer)
    this.#publish('producer.waiting')
    this.#delivery.run()
    return waiter.promise
  }

  /** Takes a value if that needs no wait, or returns what interrupted the search for one. */
  #take(
    receiver?: Receiver<T, unknown>,
    options?: WaitOptions,
  ): Weighed<T> | Interruption | undefined {
    // While values are being delivered, those left are for the consumers that already wait.
    if (this.#consumers.first !== undefined) return undefined
    if (this.#direct) {
      if (!this.#delivery.canMeet(this.#producers)) return undefined
      const search = new Search<Producer<T>>(this.#passToCaller, options)
      search.caller = receiver
      return this.#delivery.meet(this.#producers, search) ?? search.interruption
    }
    const item = this.#buffer.first
    if (item === undefined) return undefined
    this.#buffer.delete(item)
    this.#publish('item.dequeued')
    if (this.#producers.first !== undefined) this.#delivery.run()
    return item
  }

  /** Moves a value straight to its consumer. A side that made an immediate call has no wait to end. */
  #pass(
    value: T,
    { producer, consumer }: { readonly producer?: Producer<T>; readonly consumer?: Consumer<T> },
  ): void {
    if (producer !== undefined) this.#removeWait(producer)
    if (consumer !== undefined) this.#removeWait(consumer)
    producer?.waiter.resolve(() => ACCEPTED)
    consumer?.give(value)
    this.#publish('item.enqueued')
    this.#publish('item.dequeued')
    producer?.waiter.release()
    consumer?.waiter.release()
  }

  /** Takes the value of a producer for a call that has no wait to end. */
  readonly #passToCaller = (producer: Producer<T>): void => {
    this.#pass(producer.value, { producer })
  }

  #waitForValue<Result>(
    options: WaitOptions | undefined,
    receiver: Receiver<T, Result>,
  ): Promise<Result> {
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
    if (this.#consumers.full) {
      waiter.reject(this.#refuse(this.#consumers))
      waiter.release()
      return waiter.promise
    }
    consumer = new ReceiverWait(waiter, receiver)
    this.#consumers.push(consumer)
    consumer.siblings?.add(consumer)
    this.#publish('consumer.waiting')
    this.#delivery.run()
    return waiter.promise
  }

  #leave(iteration: Iteration<T>): void {
    iteration.left = DONE
    const waits = [...iteration.waiting]
    this.#settle(waits, 'left')
    this.#report(waits, 'interrupted')
  }

  /**
   * Passes a value to a waiting consumer or accepts that of a waiting producer.
   * Once the queue is closed, ends the waits that nothing can satisfy. Returns
   * false if there is nothing to do.
   */
  #advance(): boolean {
    const item = this.#buffer.first
    const consumer = this.#consumers.first
    const producer = this.#producers.first
    if (consumer !== undefined && item !== undefined) this.#handOver(item, consumer)
    else if (consumer !== undefined && this.closed) this.#endCalls()
    else if (producer !== undefined && this.#buffer.fits(producer.weight)) this.#accept(producer)
    // Only a queue without a buffer can have both and still not fit the value.
    else if (producer !== undefined && consumer !== undefined) this.#introduce(producer, consumer)
    else return false
    return true
  }

  #handOver(item: Item<T>, consumer: Consumer<T>): void {
    const { waiter } = consumer
    // The value stays in the queue until the consumer is sure to receive it.
    if (waiter.catchUp()) return
    this.#buffer.delete(item)
    this.#removeWait(consumer)
    consumer.give(item.value)
    if (this.#exhausted) this.#endCalls('item.dequeued')
    else this.#publish('item.dequeued')
    waiter.release()
  }

  /** Lets two waiting callers exchange a value, once both are sure to take part. */
  #introduce(producer: Producer<T>, consumer: Consumer<T>): void {
    if (consumer.waiter.catchUp() || producer.waiter.catchUp()) return
    // Catching up with the producer can end the other wait or close the queue.
    if (consumer.waiter.ended || this.closed) return
    this.#pass(producer.value, { producer, consumer })
  }

  #accept(producer: Producer<T>): void {
    const { waiter, value, weight } = producer
    // Catching up reads the caller's clock, which can close the queue without ending the wait.
    if (waiter.catchUp() || this.closed) return
    this.#removeWait(producer)
    this.#buffer.push(value, weight)
    waiter.resolve(() => ACCEPTED)
    this.#publish('item.enqueued')
    waiter.release()
  }

  /**
   * Ends the calls that a closed queue cannot satisfy. Deadlines that had passed
   * come first, with whatever their listeners do. Then all the calls end before
   * observers hear of the transition that caused it, because they could interrupt
   * them. Runs as part of a delivery, so that nothing is handed over meanwhile.
   */
  #endCalls(cause?: QueueTransitionType): void {
    for (const { waiter } of this.#waits()) waiter.catchUp()
    this.#delivery.endSearch()
    const ended = this.#waits(this.#exhausted)
    const disposed = this.#state === 'disposed'
    this.#settle(ended, disposed ? 'disposed' : 'closed')
    // A listener that disposed the queue has already ended everything and reported that.
    if (cause !== undefined && !(disposed && cause === 'queue.closed')) this.#publish(cause)
    this.#report(ended, 'closed')
  }

  /** Everyone who waits, or only the producers. */
  #waits(withConsumers = true): Wait<T>[] {
    const producers = this.#producers.toArray()
    return withConsumers ? [...producers, ...this.#consumers.toArray()] : producers
  }

  /** Removes all the waits before observers run, because the queue cannot serve an ended one. */
  #settle(waits: readonly Wait<T>[], cause: EndCause): void {
    for (const wait of waits) {
      this.#removeWait(wait)
      wait.end(cause)
    }
  }

  #report(waits: readonly Wait<T>[], transition: 'closed' | 'interrupted'): void {
    for (const { side, waiter } of waits) {
      this.#publish(`${side}.${transition}`)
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

  #removeWait(wait: Wait<T>): void {
    if (wait.side === 'producer') {
      this.#producers.delete(wait)
      return
    }
    this.#consumers.delete(wait)
    wait.siblings?.delete(wait)
  }

  #publish(type: QueueTransitionType): void {
    // Spreading a snapshot would make each event noticeably slower.
    this.#events?.publish({
      type,
      buffered: this.#buffer.count,
      bufferedWeight: this.#buffer.weight,
      waitingProducers: this.#producers.length,
      waitingConsumers: this.#consumers.length,
      closed: this.closed,
    })
  }

  #reportDiscardFailure(error: unknown): void {
    this.#events?.publish({ type: 'discard.failed', error, ...this.snapshot() })
  }
}
