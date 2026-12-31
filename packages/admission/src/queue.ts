import type { WaitOptions } from '@resiliencejs/sync'
import {
  checkInteger,
  interruptionOf,
  Waiter,
  type DisposalHook,
} from '@resiliencejs/sync/internal'
import { boundsOf, type QueueBounds } from './bounds.js'
import { Delivery } from './delivery.js'
import { Discards } from './discards.js'
import { QueueFullError, type WaiterLimitError } from './errors.js'
import { QueueEvents, type QueueSnapshot, type QueueTransitionType } from './events.js'
import { ItemBuffer, type Item } from './item-buffer.js'
import { checkCallbacks, type QueueOptions } from './options.js'
import { canWait, Overflow, strategyOf } from './overflow.js'
import {
  ACCEPTED,
  CLOSED,
  EMPTY,
  FULL,
  type AcceptedItem,
  type DequeuedItem,
  type DequeueResult,
  type DiscardedItem,
  type EnqueueResult,
} from './results.js'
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

/** Takes values as they are requested. It can be used in one `for await` loop or by hand. */
export interface QueueIterator<T> extends AsyncIterableIterator<T, undefined, void> {
  next(): Promise<IteratorResult<T, undefined>>
  /** Leaves the queue. Pending requests end as `done` without taking a value. */
  return(): Promise<IteratorResult<T, undefined>>
  [Symbol.asyncIterator](): QueueIterator<T>
}

const isInterrupted = (options: WaitOptions | undefined): boolean =>
  interruptionOf(options) !== undefined

/**
 * Hands values from producers to consumers, each to exactly one. Values leave in
 * the order they were enqueued and consumers are served in the order they
 * arrived. A `capacity` bounds what the queue holds. Producers then wait for
 * space in the order they arrived, even if a later value would fit sooner,
 * unless `overflow` chooses another strategy.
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

  readonly #buffer: ItemBuffer<T>
  readonly #producers: WaitingLine<Producer<T>>
  readonly #consumers: WaitingLine<Consumer<T>>
  readonly #bounds: QueueBounds
  readonly #weight: QueueOptions<T>['weight']
  readonly #events: QueueEvents | undefined
  readonly #overflow: Overflow<T>
  readonly #discards: Discards<T>
  #state: 'open' | 'closed' | 'disposed' = 'open'
  readonly #delivery = new Delivery(() => this.#advance())

  constructor(options: QueueOptions<T> = {}) {
    checkCallbacks(options)
    const { onDiscard, onEvent, weight } = options
    const strategy = strategyOf(options)
    this.#bounds = boundsOf(options, canWait(strategy))
    this.#buffer = new ItemBuffer(this.#bounds)
    this.#producers = new WaitingLine('producer', this.#bounds.producers)
    this.#consumers = new WaitingLine('consumer', this.#bounds.consumers)
    this.#weight = weight
    this.#discards = new Discards(onDiscard, {
      discarded: (): void => this.#publish('item.discarded'),
      failed: (error): void =>
        this.#events?.publish({ type: 'discard.failed', error, ...this.snapshot() }),
    })
    this.#overflow = new Overflow(strategy, {
      buffer: this.#buffer,
      discards: this.#discards,
      delivery: this.#delivery,
      isClosed: (): boolean => this.closed,
    })
    if (onEvent !== undefined) this.#events = new QueueEvents(onEvent)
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
    this.#overflow.refuseReentry()
    if (this.closed) return
    this.#state = 'closed'
    this.#publish('queue.closed')
    this.#delivery.run()
  }

  /**
   * Closes the queue, ends every wait with a {@link ClosedError} and passes each
   * buffered value to `onDiscard`. Has no effect on a queue that is disposed, or
   * closed with nothing left to deliver.
   */
  dispose(): void {
    this.#overflow.refuseReentry()
    if (this.#state === 'disposed' || this.#exhausted) return
    this.#state = 'disposed'
    for (let item = this.#buffer.first; item !== undefined; item = this.#buffer.first) {
      this.#buffer.delete(item)
      this.#discards.add(item.value, 'disposed')
    }
    this.#publish('queue.disposed')
    // A delivery in progress would end the waits only after the values were handled.
    this.#endWaits([...this.#producers.toArray(), ...this.#consumers.toArray()])
    this.#discards.handle()
  }

  /**
   * Gives the value to the queue at once, which passes it to the longest
   * waiting consumer. A value overflows if it does not fit or earlier producers
   * still wait, and in a queue without a buffer unless a consumer waits. The
   * `overflow` strategy can then make room for it or report it as `discarded`.
   * Otherwise the result is `full`. The caller keeps the value then, and if this throws.
   *
   * @throws {ClosedError} if the queue is closed.
   * @throws whatever a custom overflow strategy throws, or an error if its action is invalid.
   * @throws {RangeError} if the value weighs more than the queue can ever hold.
   */
  tryEnqueue(value: T): EnqueueResult {
    this.#overflow.refuseReentry()
    const weight = this.#weigh(value)
    if (this.#offer(value, weight) || this.#offerDirectly(value)) return ACCEPTED
    // Looking for a consumer can have run listeners that closed the queue.
    if (this.closed) throw closedError()
    return this.#handleOverflow({ value, weight }) ?? FULL
  }

  /**
   * Gives the value to the queue once it fits and this caller's turn comes. If
   * the queue has no buffer, that is when a consumer takes the value.
   * The caller keeps the value if this rejects:
   *
   * - with the original reason if the wait is interrupted first, or was before it started
   * - with a {@link ClosedError} if the queue is closed first
   * - with a {@link QueueFullError} if the overflow strategy rejects the value
   * - with the error of a custom overflow strategy that throws or returns an invalid action
   * - with a {@link WaiterLimitError} if too many producers already wait
   * - with a `RangeError` if the value weighs more than the queue can ever hold
   *
   * If it fulfills as `discarded`, the overflow strategy passed the value to
   * `onDiscard`. The queue, or the consumer that took it, owns the value once the
   * promise fulfills, even if an interruption follows before the caller resumes.
   */
  enqueue(value: T, options?: WaitOptions): Promise<AcceptedItem | DiscardedItem> {
    try {
      this.#overflow.refuseReentry()
      const weight = this.#weigh(value)
      const interruption = interruptionOf(options)
      if (interruption !== undefined) return Promise.reject(interruption.reason)
      if (this.#offer(value, weight) || this.#offerDirectly(value, options)) {
        return Promise.resolve(ACCEPTED)
      }
      const late = this.#interruptionMeanwhile(options)
      if (late !== undefined) return Promise.reject(late.reason)
      if (this.closed) return Promise.reject(closedError())
      const offer = { value, weight }
      const result = this.#handleOverflow(offer, options)
      if (result === undefined) {
        if (this.#producers.full) return Promise.reject(this.#refuse(this.#producers))
        return this.#waitForSpace(offer, options)
      }
      if (result.kind !== 'full') return Promise.resolve(result)
      this.#publish('producer.refused')
      return Promise.reject(new QueueFullError())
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
    this.#overflow.refuseReentry()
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
      this.#overflow.refuseReentry()
      if (receiver.left !== undefined) return Promise.resolve(receiver.left)
      const interruption = interruptionOf(options)
      // Reading the sources can run listeners that make the caller leave.
      if (receiver.left !== undefined) return Promise.resolve(receiver.left)
      if (interruption !== undefined) return Promise.reject(interruption.reason)
      const item = this.#take(receiver, options)
      if (item !== undefined) return Promise.resolve(receiver.item(item.value))
      const late = this.#interruptionMeanwhile(options)
      if (receiver.left !== undefined) return Promise.resolve(receiver.left)
      if (late !== undefined) return Promise.reject(late.reason)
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

  /** Handles a value that would have to wait. Returns undefined if it still has to. */
  #handleOverflow(offer: Weighed<T>, options?: WaitOptions): EnqueueResult | undefined {
    let result: EnqueueResult | undefined
    try {
      result = this.#overflow.apply(offer, options)
      if (result === ACCEPTED) this.#publish('item.enqueued')
    } finally {
      // An eviction can free more space than the value takes, and a strategy can interrupt waits.
      this.#delivery.run()
    }
    this.#discards.handle()
    return result
  }

  /** Hands the value to a waiting consumer if the queue has no buffer. */
  #offerDirectly(value: T, options?: WaitOptions): boolean {
    if (!this.#direct || this.#producers.first !== undefined) return false
    const consumer = this.#delivery.meet(this.#consumers, {
      isOver: () => isInterrupted(options) || this.closed,
      exchange: (found) => this.#pass(value, { consumer: found }),
    })
    return consumer !== undefined
  }

  /** Reports a caller that would exceed the limit and returns the reason to reject it with. */
  #refuse(line: WaitingLine<Producer<T>> | WaitingLine<Consumer<T>>): WaiterLimitError {
    this.#publish(`${line.side}.refused`)
    return line.limitError()
  }

  /** What interrupted a call while it looked for a peer, which can run listeners. */
  #interruptionMeanwhile(options: WaitOptions | undefined): ReturnType<typeof interruptionOf> {
    return this.#direct ? interruptionOf(options) : undefined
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

  /** Takes a value if that needs no wait. */
  #take(receiver?: Receiver<T, unknown>, options?: WaitOptions): Weighed<T> | undefined {
    // While values are being delivered, those left are for the consumers that already wait.
    if (this.#consumers.first !== undefined) return undefined
    if (this.#direct) {
      return this.#delivery.meet(this.#producers, {
        // Reading the sources can run listeners, so it comes first.
        isOver: () => isInterrupted(options) || receiver?.left !== undefined || this.closed,
        exchange: (producer) => this.#pass(producer.value, { producer }),
      })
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
    this.#endTogether([...iteration.waiting], 'left')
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
    if (producer !== undefined && this.closed) this.#endWaits(this.#producers.toArray())
    else if (consumer !== undefined && item !== undefined) this.#handOver(item, consumer)
    else if (consumer !== undefined && this.closed) this.#endWaits(this.#consumers.toArray())
    else if (producer !== undefined && this.#buffer.fits(producer.weight)) this.#accept(producer)
    // Only a queue without a buffer can have both and still not fit the value.
    else if (producer !== undefined && consumer !== undefined) this.#introduce(producer, consumer)
    else return false
    return true
  }

  #handOver(item: Item<T>, consumer: Consumer<T>): void {
    const { waiter } = consumer
    // The value stays in the queue until the consumer is sure to receive it. Catching up reads the
    // caller's clock, which can evict the value without ending the wait.
    if (waiter.catchUp() || this.#buffer.first !== item) return
    this.#buffer.delete(item)
    this.#removeWait(consumer)
    consumer.give(item.value)
    this.#publish('item.dequeued')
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
    // Catching up reads the caller's clock, which can close the queue or take the space without ending the wait.
    if (waiter.catchUp() || this.closed || !this.#buffer.fits(weight)) return
    this.#removeWait(producer)
    this.#buffer.push(value, weight)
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
    this.#endTogether(pending, this.#state === 'disposed' ? 'disposed' : 'closed')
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
}
