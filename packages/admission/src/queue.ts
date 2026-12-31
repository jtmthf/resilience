import { ClosedError, type WaitOptions } from '@resiliencejs/sync'
import {
  interruptionOf,
  LinkedQueue,
  Waiter,
  type DisposalHook,
  type Linked,
} from '@resiliencejs/sync/internal'
import {
  QueueEvents,
  type QueueEventHandler,
  type QueueSnapshot,
  type QueueTransitionType,
} from './events.js'

/** Why the queue gave up a value. */
export type DiscardReason = 'disposed'

export interface QueueOptions<T> {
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

/** The queue owns the value from now on. */
export interface EnqueueResult {
  readonly kind: 'accepted'
}

/**
 * A value that the caller now owns. The wrapper tells a queued `undefined` or
 * `null` from an empty queue, and keeps `await` from unwrapping a queued promise.
 */
export interface DequeuedItem<T> {
  readonly kind: 'item'
  readonly value: T
}

/** `closed` means that no value will ever follow, while `empty` can change. */
export type DequeueResult<T> =
  | DequeuedItem<T>
  | { readonly kind: 'empty' }
  | { readonly kind: 'closed' }

interface Item<T> extends Linked<Item<T>> {
  readonly value: T
}

/** Takes values as they are requested. It can be used in one `for await` loop or by hand. */
export interface QueueIterator<T> extends AsyncIterableIterator<T, undefined, void> {
  next(): Promise<IteratorResult<T, undefined>>
  /** Leaves the queue. Pending requests end as `done` without taking a value. */
  return(): Promise<IteratorResult<T, undefined>>
  [Symbol.asyncIterator](): QueueIterator<T>
}

/** How one kind of caller sees what the queue does. */
interface Receiver<T, Result> {
  item(value: T): Result
  /** The result when a closed queue has no values left, or undefined to reject instead. */
  readonly exhausted: Result | undefined
  /** The result of every request once the caller has left, or undefined until then. */
  readonly left: Result | undefined
  /** The caller's waits, for callers that can leave. */
  readonly waiting: Set<Consumer<T>> | undefined
}

/** Why the queue ended a wait without a value. */
type EndCause = 'exhausted' | 'disposed' | 'left'

/** One wait in the queue, whatever kind of result its caller expects. */
interface Consumer<T> extends Linked<Consumer<T>> {
  readonly waiter: Pick<Waiter, 'ended' | 'catchUp' | 'release'>
  /** The caller's waits, which include this one. */
  readonly siblings: Set<Consumer<T>> | undefined
  give(value: T): void
  end(cause: EndCause): void
}

class ReceiverWait<T, Result> implements Consumer<T> {
  readonly waiter: Waiter<Result>
  readonly #receiver: Receiver<T, Result>
  previous: Consumer<T> | undefined = undefined
  next: Consumer<T> | undefined = undefined

  constructor(waiter: Waiter<Result>, receiver: Receiver<T, Result>) {
    this.waiter = waiter
    this.#receiver = receiver
  }

  get siblings(): Set<Consumer<T>> | undefined {
    return this.#receiver.waiting
  }

  give(value: T): void {
    this.waiter.resolve(() => this.#receiver.item(value))
  }

  end(cause: EndCause): void {
    const { exhausted } = this.#receiver
    if (cause === 'disposed' || exhausted === undefined) this.waiter.reject(closedError())
    // Requests of a caller that left end in the same way as those on an exhausted queue.
    else this.waiter.resolve(() => exhausted)
  }
}

const DONE: IteratorReturnResult<undefined> = Object.freeze({ done: true, value: undefined })

const DEQUEUE = {
  item: <T>(value: T): DequeuedItem<T> => ({ kind: 'item', value }),
  exhausted: undefined,
  left: undefined,
  waiting: undefined,
}

/** The requests of one iterator. */
class Iteration<T> implements Receiver<T, IteratorResult<T, undefined>> {
  readonly exhausted = DONE
  readonly waiting = new Set<Consumer<T>>()
  left: typeof DONE | undefined

  item(value: T): IteratorResult<T, undefined> {
    return { done: false, value }
  }
}

const ACCEPTED: EnqueueResult = Object.freeze({ kind: 'accepted' })
const EMPTY: DequeueResult<never> = Object.freeze({ kind: 'empty' })
const CLOSED: DequeueResult<never> = Object.freeze({ kind: 'closed' })

/**
 * Hands values from producers to consumers, each to exactly one. Values leave in
 * the order they were enqueued and consumers are served in the order they
 * arrived. The queue is unbounded, so enqueuing never waits.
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
  readonly #consumers = new LinkedQueue<Consumer<T>>()
  readonly #events: QueueEvents | undefined
  readonly #onDiscard: QueueOptions<T>['onDiscard']
  #state: 'open' | 'closed' | 'disposed' = 'open'
  #buffered = 0
  #waitingConsumers = 0
  #delivering = false

  constructor(options: QueueOptions<T> = {}) {
    const { onDiscard, onEvent } = options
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
      waitingConsumers: this.#waitingConsumers,
      closed: this.closed,
    }
  }

  /**
   * Permanently refuses new values. Consumers still receive the buffered ones,
   * and then pending and future waits reject with a {@link ClosedError}.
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
    this.#publish('queue.disposed')
    // A delivery in progress would end the waits only after the values were handled.
    this.#endWaits()
    for (let item = discarded.first; item !== undefined; item = discarded.first) {
      discarded.delete(item)
      this.#discard(item.value)
    }
  }

  /**
   * Gives the value to the queue at once, which passes it to the longest waiting consumer.
   *
   * @throws {ClosedError} if the queue is closed. The caller keeps the value.
   */
  tryEnqueue(value: T): EnqueueResult {
    if (this.closed) throw closedError()
    this.#items.push({ value, previous: undefined, next: undefined })
    this.#buffered++
    this.#publish('item.enqueued')
    this.#deliver()
    return ACCEPTED
  }

  /**
   * Gives the value to the queue. Rejects with the original reason if the
   * caller was already interrupted, and otherwise with a {@link ClosedError} if
   * the queue is closed. The caller then keeps the value.
   */
  enqueue(value: T, options?: WaitOptions): Promise<EnqueueResult> {
    try {
      const interruption = interruptionOf(options)
      if (interruption !== undefined) return Promise.reject(interruption.reason)
      return Promise.resolve(this.tryEnqueue(value))
    } catch (error) {
      // The queue is closed, the sources are invalid or the clock behind the scope's deadline failed.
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
   * {@link ClosedError} once the queue is closed and has no values left.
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
      if (!this.#exhausted) return this.#wait(options, receiver)
      const { exhausted } = receiver
      return exhausted === undefined || this.#state === 'disposed'
        ? Promise.reject(closedError())
        : Promise.resolve(exhausted)
    } catch (error) {
      return Promise.reject(error)
    }
  }

  #take(): Item<T> | undefined {
    const item = this.#items.first
    // While values are being delivered, those left are for the consumers that already wait.
    if (item === undefined || this.#consumers.first !== undefined) return undefined
    this.#removeItem(item)
    this.#publish('item.dequeued')
    return item
  }

  #wait<Result>(options: WaitOptions | undefined, receiver: Receiver<T, Result>): Promise<Result> {
    // An interruption during construction has no consumer to withdraw yet.
    let consumer: Consumer<T> | undefined = undefined
    const waiter = new Waiter<Result>(options, () => {
      if (consumer === undefined) return
      this.#removeConsumer(consumer)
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
   * Passes values to waiting consumers until either runs out. If the queue is
   * then exhausted, ends the remaining waits. Catching up removes a consumer
   * whose interruption came first, and its listeners can use this queue. They
   * leave deliveries to the loop in progress, which starts each turn from the
   * queue as it then is, so that they never nest.
   */
  #deliver(): void {
    if (this.#delivering) return
    this.#delivering = true
    try {
      for (;;) {
        const item = this.#items.first
        const consumer = this.#consumers.first
        if (consumer === undefined) return
        if (item === undefined) {
          if (this.closed) this.#endWaits()
          return
        }
        const { waiter } = consumer
        // The value stays in the queue until the consumer is sure to receive it.
        if (waiter.catchUp()) continue
        this.#removeItem(item)
        this.#removeConsumer(consumer)
        consumer.give(item.value)
        this.#publish('item.dequeued')
        waiter.release()
      }
    } finally {
      this.#delivering = false
    }
  }

  /**
   * Ends every wait on an exhausted queue. Catching up can run listeners that
   * end some of them first, even through this method. Nobody can join meanwhile.
   */
  #endWaits(): void {
    const consumers = this.#consumers.toArray()
    for (const { waiter } of consumers) waiter.catchUp()
    const pending = consumers.filter(({ waiter }) => !waiter.ended)
    this.#endTogether(pending, this.#state === 'disposed' ? 'disposed' : 'exhausted')
  }

  /** Removes all the consumers before observers run, because the queue cannot serve an ended wait. */
  #endTogether(consumers: readonly Consumer<T>[], cause: EndCause): void {
    for (const consumer of consumers) {
      this.#removeConsumer(consumer)
      consumer.end(cause)
    }
    for (const { waiter } of consumers) {
      this.#publish(cause === 'left' ? 'consumer.interrupted' : 'consumer.closed')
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

  #removeItem(item: Item<T>): void {
    this.#items.delete(item)
    this.#buffered--
  }

  #removeConsumer(consumer: Consumer<T>): void {
    this.#consumers.delete(consumer)
    consumer.siblings?.delete(consumer)
    this.#waitingConsumers--
  }

  #publish(type: QueueTransitionType): void {
    // Spreading a snapshot would make each event noticeably slower.
    this.#events?.publish({
      type,
      buffered: this.#buffered,
      waitingConsumers: this.#waitingConsumers,
      closed: this.closed,
    })
  }

  #reportDiscardFailure(error: unknown): void {
    this.#events?.publish({ type: 'discard.failed', error, ...this.snapshot() })
  }
}

function closedError(): ClosedError {
  return new ClosedError('The queue was closed')
}
