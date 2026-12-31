import type { WaitOptions } from '@resiliencejs/sync'
import { interruptionOf, Waiter } from '@resiliencejs/sync/internal'
import { checkedWeight } from './bounds.js'
import { QueueFullError } from './errors.js'
import type { Exchange } from './exchange.js'
import type { Item } from './item.js'
import type { QueueOptions } from './options.js'
import { Overflow, type OverflowStrategy } from './overflow.js'
import {
  ACCEPTED,
  FULL,
  type AcceptedItem,
  type DiscardedItem,
  type EnqueueResult,
} from './results.js'
import { Search, type Interruption } from './search.js'
import { closedError, Producer, type Consumer, type Weighed } from './waits.js'

/** The side of a queue that producers use. */
export class Intake<T> {
  readonly #exchange: Exchange<T>
  readonly #weight: QueueOptions<T>['weight']
  readonly #overflow: Overflow<T>

  constructor(
    exchange: Exchange<T>,
    options: {
      readonly weight: QueueOptions<T>['weight']
      readonly strategy: OverflowStrategy<T>
    },
  ) {
    this.#exchange = exchange
    this.#weight = options.weight
    this.#overflow = new Overflow(options.strategy, {
      buffer: exchange.buffer,
      discards: exchange.discards,
      standstill: exchange.standstill,
      refusal: (): Interruption | undefined => exchange.refusal,
    })
  }

  tryEnqueue(value: T): EnqueueResult {
    const { delivery, standstill } = this.#exchange
    standstill.refuseReentry()
    const weight = this.#weigh(value)
    if (this.#offer(value, weight) || this.#offerDirectly(value) === 'accepted') return ACCEPTED
    // Looking for a consumer can have run listeners that closed the queue.
    if (this.#exchange.closed) throw closedError()
    // Nothing can change, so the offer below is not needed.
    if (this.#overflow.passive) return FULL
    const result = this.#handleOverflow({ value, weight })
    if (result === undefined) delivery.run()
    return result ?? FULL
  }

  enqueue(value: T, options?: WaitOptions): Promise<AcceptedItem | DiscardedItem> {
    const { delivery, diagnostics, standstill, waits } = this.#exchange
    try {
      standstill.refuseReentry()
      const weight = this.#weigh(value)
      const interruption = interruptionOf(options)
      if (interruption !== undefined) return Promise.reject(interruption.reason)
      if (this.#accept(this.#place(value, weight), options)) return Promise.resolve(ACCEPTED)
      const offered = this.#offerDirectly(value, options)
      if (offered === 'accepted') return Promise.resolve(ACCEPTED)
      if (offered !== undefined) return Promise.reject(offered.reason)
      if (this.#exchange.closed) return Promise.reject(closedError())
      const offer = { value, weight }
      const result = this.#handleOverflow(offer, options)
      if (result === undefined) {
        try {
          if (waits.producers.full) return Promise.reject(this.#exchange.refuse(waits.producers))
          return this.#waitForSpace(offer, options)
        } finally {
          delivery.run()
        }
      }
      if (result.kind !== 'full') return Promise.resolve(result)
      diagnostics.publish('producer.refused')
      return Promise.reject(new QueueFullError())
    } catch (error) {
      // The queue is closed or deciding, the weight or sources are invalid, or the clock behind the
      // scope's deadline, the order or the overflow strategy failed.
      return Promise.reject(error)
    }
  }

  /** @throws {RangeError} if the weight is invalid or could never fit. */
  #weigh(value: T): number {
    const weigh = this.#weight
    if (weigh === undefined) return 1
    return checkedWeight(weigh(value), this.#exchange.bounds)
  }

  /** Accepts a synchronous offer if it fits and no producer is ahead. */
  #offer(value: T, weight: number): boolean {
    const { buffer, delivery, diagnostics, waits } = this.#exchange
    const { refusal } = this.#exchange
    if (refusal !== undefined) throw refusal.reason
    if (waits.producers.first !== undefined || !buffer.fits(weight)) return false
    const item = buffer.scheduled
      ? this.#placeScheduled(value, weight)
      : buffer.place(value, weight)
    buffer.add(item)
    diagnostics.publish('item.enqueued')
    delivery.run()
    return true
  }

  /** Stages an offer for an enqueue that can still be interrupted before acceptance. */
  #place(value: T, weight: number): Item<T> | undefined {
    const { buffer, waits } = this.#exchange
    const { refusal } = this.#exchange
    if (refusal !== undefined) throw refusal.reason
    if (waits.producers.first !== undefined || !buffer.fits(weight)) return undefined
    return buffer.scheduled ? this.#placeScheduled(value, weight) : buffer.place(value, weight)
  }

  #placeScheduled(value: T, weight: number): Item<T> {
    try {
      return this.#exchange.buffer.place(value, weight)
    } catch (error) {
      this.#exchange.delivery.run()
      throw error
    }
  }

  #accept(item: Item<T> | undefined, options?: WaitOptions): boolean {
    if (item === undefined) return false
    const { buffer, delivery, diagnostics } = this.#exchange
    try {
      buffer.checkInterruption(item, options)
    } catch (error) {
      delivery.run()
      throw error
    }
    buffer.add(item)
    diagnostics.publish('item.enqueued')
    delivery.run()
    return true
  }

  /**
   * Handles a value that would have to wait. Returns undefined if it still has
   * to. The caller then runs the delivery, but only once its producer waits.
   * Code that the delivery runs can close the queue or interrupt the call, and
   * only a wait ends for whichever comes first.
   */
  #handleOverflow(offer: Weighed<T>, options?: WaitOptions): EnqueueResult | undefined {
    const { delivery, diagnostics, discards } = this.#exchange
    if (this.#overflow.passive) return this.#overflow.apply(offer, options)
    let result: EnqueueResult | undefined
    try {
      result = this.#overflow.apply(offer, options)
    } catch (error) {
      // A strategy can have interrupted waits before it failed.
      delivery.run()
      throw error
    }
    if (result === undefined) return undefined
    if (result === ACCEPTED) diagnostics.publish('item.enqueued')
    // An eviction can free more space than the value takes, and a strategy can interrupt waits.
    delivery.run()
    discards.handle()
    return result
  }

  /** Hands the value to a waiting consumer if the queue has no buffer, or returns what interrupted that. */
  #offerDirectly(value: T, options?: WaitOptions): 'accepted' | Interruption | undefined {
    const { delivery, waits } = this.#exchange
    if (!this.#exchange.direct || waits.producers.first !== undefined) return undefined
    if (!delivery.canMeet(waits.consumers)) return undefined
    const search = new Search<Consumer<T>>(
      (consumer) => this.#exchange.pass(value, { consumer }),
      options,
    )
    const consumer = delivery.meet(waits.consumers, search)
    return consumer === undefined ? search.interruption : 'accepted'
  }

  #withdraw(producer: Producer<T>): void {
    const { delivery, diagnostics, waits } = this.#exchange
    waits.delete(producer)
    diagnostics.publish('producer.interrupted')
    // The value of the next producer can be lighter.
    delivery.run()
  }

  /** Lets a producer join the line. The caller has to run the delivery afterwards. */
  #waitForSpace(offer: Weighed<T>, options: WaitOptions | undefined): Promise<AcceptedItem> {
    const { diagnostics, waits } = this.#exchange
    // An interruption during construction has no producer to withdraw yet.
    let producer: Producer<T> | undefined = undefined
    const waiter = new Waiter<AcceptedItem>(options, () => {
      if (producer !== undefined) this.#withdraw(producer)
    })
    if (waiter.ended) return waiter.promise
    // Following the sources reads the caller's clock, which can have used the queue meanwhile.
    const { refusal } = this.#exchange
    if (refusal !== undefined || waits.producers.full) {
      waiter.reject(refusal === undefined ? this.#exchange.refuse(waits.producers) : refusal.reason)
      waiter.release()
      return waiter.promise
    }
    producer = new Producer(waiter, offer)
    waits.producers.push(producer)
    diagnostics.publish('producer.waiting')
    return waiter.promise
  }
}
