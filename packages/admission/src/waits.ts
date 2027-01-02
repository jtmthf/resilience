import { ClosedError } from '@resiliencejs/sync'
import { LinkedQueue, type Linked, type Waiter } from '@resiliencejs/sync/internal'
import type { QueueBounds } from './bounds.js'
import { WaiterLimitError } from './errors.js'
import type { Lifetime } from './lifetime.js'
import type { AcceptedItem, DequeuedItem, DiscardedItem } from './results.js'

/** A value and what it counts towards the capacity. */
export interface Weighed<T> {
  readonly value: T
  readonly weight: number
}

/** A value that a producer offers. */
export interface Offer<T> extends Weighed<T> {
  /** Undefined if the value never expires. */
  readonly lifetime: Lifetime | undefined
}

/** How one kind of caller sees what the queue does. */
export interface Receiver<T, Result> {
  item(value: T): Result
  /** The result when a closed queue has no values left, or undefined to reject instead. */
  readonly exhausted: Result | undefined
  /** The result of every request once the caller has left, or undefined until then. */
  readonly left: Result | undefined
  /** The caller's waits, for callers that can leave. */
  readonly waiting: Set<Consumer<T>> | undefined
}

export type Side = 'producer' | 'consumer' | 'readiness'

/** Why the queue ended a wait without a value. */
export type EndCause = 'closed' | 'disposed' | 'left'

/** One wait for space. The producer owns the value until the queue accepts it. */
export class Producer<T> implements Offer<T>, Linked<Producer<T>> {
  readonly side = 'producer'
  readonly waiter: Waiter<AcceptedItem | DiscardedItem>
  readonly value: T
  readonly weight: number
  readonly lifetime: Lifetime | undefined
  previous: Producer<T> | undefined = undefined
  next: Producer<T> | undefined = undefined

  constructor(waiter: Waiter<AcceptedItem | DiscardedItem>, { value, weight, lifetime }: Offer<T>) {
    this.waiter = waiter
    this.value = value
    this.weight = weight
    this.lifetime = lifetime
  }

  end(): void {
    this.waiter.reject(closedError())
  }
}

/** One wait for a value, whatever kind of result its caller expects. */
export interface Consumer<T> extends Linked<Consumer<T>> {
  readonly side: 'consumer'
  readonly waiter: Pick<Waiter, 'ended' | 'catchUp' | 'reject' | 'release'>
  /** The caller's waits, which include this one. */
  readonly siblings: Set<Consumer<T>> | undefined
  give(value: T): void
  end(cause: EndCause): void
}

/** One wait until the queue is ready for a value. Its caller holds none that the queue knows of. */
export class ReadinessWait implements Linked<ReadinessWait> {
  readonly side = 'readiness'
  readonly waiter: Waiter
  readonly weight: number
  previous: ReadinessWait | undefined = undefined
  next: ReadinessWait | undefined = undefined

  constructor(waiter: Waiter, weight: number) {
    this.waiter = waiter
    this.weight = weight
  }

  end(): void {
    this.waiter.reject(closedError())
  }
}

export type Wait<T> = Producer<T> | Consumer<T> | ReadinessWait

/** The waits of one side in arrival order, and how many there can be. */
export class WaitingLine<W extends Linked<W> & { readonly side: Side }> {
  readonly side: W['side']
  readonly #waits = new LinkedQueue<W>()
  readonly #limit: number
  #length = 0

  constructor(side: W['side'], limit: number) {
    this.side = side
    this.#limit = limit
  }

  get first(): W | undefined {
    return this.#waits.first
  }

  get length(): number {
    return this.#length
  }

  /** Whether nobody else can start to wait. */
  get full(): boolean {
    return this.#length >= this.#limit
  }

  push(wait: W): void {
    this.#waits.push(wait)
    this.#length++
  }

  delete(wait: W): void {
    this.#waits.delete(wait)
    this.#length--
  }

  toArray(): W[] {
    return this.#waits.toArray()
  }

  limitError(): WaiterLimitError {
    return new WaiterLimitError(
      `Too many ${this.side}s are already waiting (limit: ${this.#limit})`,
    )
  }
}

/** Everyone who waits on one queue. */
export class Waits<T> {
  readonly producers: WaitingLine<Producer<T>>
  readonly consumers: WaitingLine<Consumer<T>>
  readonly readiness: WaitingLine<ReadinessWait> = new WaitingLine('readiness', Infinity)

  constructor(limits: Pick<QueueBounds, 'producers' | 'consumers'>) {
    this.producers = new WaitingLine('producer', limits.producers)
    this.consumers = new WaitingLine('consumer', limits.consumers)
  }

  delete(wait: Wait<T>): void {
    if (wait.side === 'producer') {
      this.producers.delete(wait)
      return
    }
    if (wait.side === 'readiness') {
      this.readiness.delete(wait)
      return
    }
    this.consumers.delete(wait)
    wait.siblings?.delete(wait)
  }

  /** Removes and ends these waits. */
  end(waits: readonly Wait<T>[], cause: EndCause): void {
    for (const wait of waits) {
      this.delete(wait)
      wait.end(cause)
    }
  }

  toArray(): Wait<T>[] {
    return [...this.producers.toArray(), ...this.readiness.toArray(), ...this.consumers.toArray()]
  }
}

export class ReceiverWait<T, Result> implements Consumer<T> {
  readonly side = 'consumer'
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

export const DONE: IteratorReturnResult<undefined> = Object.freeze({ done: true, value: undefined })

export const DEQUEUE = {
  item: <T>(value: T): DequeuedItem<T> => ({ kind: 'item', value }),
  exhausted: undefined,
  left: undefined,
  waiting: undefined,
}

/** Takes values as they are requested. It can be used in one `for await` loop or by hand. */
export interface QueueIterator<T> extends AsyncIterableIterator<T, undefined, void> {
  next(): Promise<IteratorResult<T, undefined>>
  /** Leaves the queue. Pending requests end as `done` without taking a value. */
  return(): Promise<IteratorResult<T, undefined>>
  [Symbol.asyncIterator](): QueueIterator<T>
}

/** The requests of one iterator. */
export class Iteration<T> implements Receiver<T, IteratorResult<T, undefined>> {
  readonly exhausted: typeof DONE = DONE
  readonly waiting: Set<Consumer<T>> = new Set()
  left: typeof DONE | undefined

  item(value: T): IteratorResult<T, undefined> {
    return { done: false, value }
  }
}

interface IterationCalls<T> {
  readonly next: () => Promise<IteratorResult<T, undefined>>
  /** Ends the pending requests of an iterator that was left. */
  readonly leave: (waits: readonly Consumer<T>[]) => void
}

export function iteratorOf<T>(iteration: Iteration<T>, calls: IterationCalls<T>): QueueIterator<T> {
  return {
    next: calls.next,
    return: (): Promise<typeof DONE> => {
      iteration.left = DONE
      calls.leave([...iteration.waiting])
      return Promise.resolve(DONE)
    },
    [Symbol.asyncIterator](): QueueIterator<T> {
      return this
    },
  }
}

export function closedError(): ClosedError {
  return new ClosedError('The queue was closed')
}
