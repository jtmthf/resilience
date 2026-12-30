import type { WaitOptions } from '@resiliencejs/sync'
import { interruptionOf, LinkedQueue, Waiter, type Linked } from '@resiliencejs/sync/internal'
import {
  QueueEvents,
  type QueueEventHandler,
  type QueueEventType,
  type QueueSnapshot,
} from './events.js'

export interface QueueOptions {
  /**
   * Receives each transition synchronously, after it took effect. Failures are
   * ignored. The queue creates no events without it.
   */
  readonly onEvent?: QueueEventHandler | undefined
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

export type DequeueResult<T> = DequeuedItem<T> | { readonly kind: 'empty' }

interface Item<T> extends Linked<Item<T>> {
  readonly value: T
}

interface Consumer<T> extends Linked<Consumer<T>> {
  readonly waiter: Waiter<DequeuedItem<T>>
}

const ACCEPTED: EnqueueResult = Object.freeze({ kind: 'accepted' })
const EMPTY: DequeueResult<never> = Object.freeze({ kind: 'empty' })

/**
 * Hands values from producers to consumers, each to exactly one. Values leave in
 * the order they were enqueued and consumers are served in the order they
 * arrived. The queue is unbounded, so enqueuing never waits.
 */
export class Queue<T> {
  readonly #items = new LinkedQueue<Item<T>>()
  readonly #consumers = new LinkedQueue<Consumer<T>>()
  readonly #events: QueueEvents | undefined
  #buffered = 0
  #waitingConsumers = 0
  #delivering = false

  constructor(options?: QueueOptions) {
    const onEvent = options?.onEvent
    if (onEvent === undefined) return
    if (typeof onEvent !== 'function') throw new TypeError('Expected onEvent to be a function')
    this.#events = new QueueEvents(onEvent)
  }

  snapshot(): QueueSnapshot {
    return { buffered: this.#buffered, waitingConsumers: this.#waitingConsumers }
  }

  /** Gives the value to the queue at once, which passes it to the longest waiting consumer. */
  tryEnqueue(value: T): EnqueueResult {
    this.#items.push({ value, previous: undefined, next: undefined })
    this.#buffered++
    this.#publish('item.enqueued')
    this.#deliver()
    return ACCEPTED
  }

  /**
   * Gives the value to the queue unless the caller was already interrupted.
   * Then it rejects with the original reason and the caller keeps the value.
   */
  enqueue(value: T, options?: WaitOptions): Promise<EnqueueResult> {
    try {
      const interruption = interruptionOf(options)
      if (interruption !== undefined) return Promise.reject(interruption.reason)
      return Promise.resolve(this.tryEnqueue(value))
    } catch (error) {
      // The sources are invalid or the clock behind the scope's deadline failed.
      return Promise.reject(error)
    }
  }

  /** Takes the oldest value at once. Reports `empty` if there is none or earlier consumers still wait. */
  tryDequeue(): DequeueResult<T> {
    return this.#take() ?? EMPTY
  }

  /**
   * Fulfills with the oldest value once this caller's turn comes. Rejects with
   * the original reason if the wait is interrupted first, or was before it
   * started, and the value stays available to other consumers.
   *
   * The caller owns the value once the promise fulfills, even if an
   * interruption follows before it resumes.
   */
  dequeue(options?: WaitOptions): Promise<DequeuedItem<T>> {
    try {
      const interruption = interruptionOf(options)
      if (interruption !== undefined) return Promise.reject(interruption.reason)
      const item = this.#take()
      if (item !== undefined) return Promise.resolve(item)
      return this.#wait(options)
    } catch (error) {
      return Promise.reject(error)
    }
  }

  #take(): DequeuedItem<T> | undefined {
    const item = this.#items.first
    // While values are being delivered, those left are for the consumers that already wait.
    if (item === undefined || this.#consumers.first !== undefined) return undefined
    this.#removeItem(item)
    this.#publish('item.dequeued')
    return { kind: 'item', value: item.value }
  }

  #wait(options: WaitOptions | undefined): Promise<DequeuedItem<T>> {
    // An interruption during construction has no consumer to withdraw yet.
    let consumer: Consumer<T> | undefined = undefined
    const waiter = new Waiter<DequeuedItem<T>>(options, () => {
      if (consumer === undefined) return
      this.#removeConsumer(consumer)
      this.#publish('consumer.interrupted')
    })
    if (waiter.ended) return waiter.promise
    consumer = { waiter, previous: undefined, next: undefined }
    this.#consumers.push(consumer)
    this.#waitingConsumers++
    this.#publish('consumer.waiting')
    // Following the sources reads the caller's clock, which can have enqueued a value meanwhile.
    this.#deliver()
    return waiter.promise
  }

  /**
   * Passes values to waiting consumers until either runs out. Catching up
   * removes a consumer whose interruption came first, and its listeners can use
   * this queue. They leave deliveries to the loop in progress, which starts each
   * turn from the queue as it then is, so that they never nest.
   */
  #deliver(): void {
    if (this.#delivering) return
    this.#delivering = true
    try {
      for (;;) {
        const item = this.#items.first
        const consumer = this.#consumers.first
        if (item === undefined || consumer === undefined) return
        const { waiter } = consumer
        // The value stays in the queue until the consumer is sure to receive it.
        if (waiter.catchUp()) continue
        this.#removeItem(item)
        this.#removeConsumer(consumer)
        waiter.resolve(() => ({ kind: 'item', value: item.value }))
        this.#publish('item.dequeued')
        waiter.release()
      }
    } finally {
      this.#delivering = false
    }
  }

  #removeItem(item: Item<T>): void {
    this.#items.delete(item)
    this.#buffered--
  }

  #removeConsumer(consumer: Consumer<T>): void {
    this.#consumers.delete(consumer)
    this.#waitingConsumers--
  }

  #publish(type: QueueEventType): void {
    this.#events?.publish({
      type,
      buffered: this.#buffered,
      waitingConsumers: this.#waitingConsumers,
    })
  }
}
