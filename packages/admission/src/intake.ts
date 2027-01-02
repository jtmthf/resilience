import type { WaitOptions } from '@resiliencejs/sync'
import { interruptionOf, Waiter } from '@resiliencejs/sync/internal'
import { checkedWeight } from './bounds.js'
import { QueueFullError } from './errors.js'
import type { Exchange } from './exchange.js'
import type { Item } from './item.js'
import {
  lifetimeOf,
  type EnqueueOptions,
  type Lifetime,
  type TryEnqueueOptions,
} from './lifetime.js'
import { followedBy, NO_WAIT, type FollowedOptions, type ReadinessOptions } from './max-wait.js'
import type { QueueOptions } from './options.js'
import { Overflow, type OverflowStrategy } from './overflow.js'
import {
  ACCEPTED,
  DISCARDED,
  FULL,
  type AcceptedItem,
  type DiscardedItem,
  type EnqueueResult,
} from './results.js'
import { Search, type Interruption } from './search.js'
import { closedError, Producer, ReadinessWait, type Consumer, type Offer } from './waits.js'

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
      expirations: exchange.expirations,
      standstill: exchange.standstill,
      refusal: (): Interruption | undefined => exchange.refusal,
    })
  }

  tryEnqueue(value: T, options?: TryEnqueueOptions): EnqueueResult {
    const { delivery, standstill } = this.#exchange
    standstill.refuseReentry()
    const lifetime = this.#lifetimeOf(options)
    const weight = this.#weigh(value)
    this.#makeRoom(weight)
    if (lifetime !== undefined && this.#isOver(lifetime)) return this.#discardExpired(value)
    const item = this.#place(value, weight)
    if (item !== undefined) {
      if (lifetime !== undefined) this.#startLifetime(item, lifetime)
      this.#accept(item)
      return ACCEPTED
    }
    if (this.#offerDirectly(value) === 'accepted') return ACCEPTED
    // Looking for a consumer can have run listeners that closed the queue.
    if (this.#exchange.closed) throw closedError()
    // Nothing can change, so the offer below is not needed.
    if (this.#overflow.passive) return FULL
    const result = this.#handleOverflow({ value, weight, lifetime })
    if (result === undefined) delivery.run()
    return result ?? FULL
  }

  enqueue(value: T, options?: EnqueueOptions): Promise<AcceptedItem | DiscardedItem> {
    const { delivery, diagnostics, standstill, waits } = this.#exchange
    try {
      standstill.refuseReentry()
      const followed = followedBy(options, this.#exchange.time)
      const lifetime = this.#lifetimeOf(options)
      const weight = this.#weigh(value)
      this.#makeRoom(weight)
      const isOver = lifetime !== undefined && this.#isOver(lifetime)
      const interruption = interruptionOf(options)
      if (interruption !== undefined) return Promise.reject(interruption.reason)
      if (isOver) return Promise.resolve(this.#discardExpired(value))
      const item = this.#place(value, weight)
      if (item !== undefined) {
        if (options !== undefined) this.#checkInterruption(item, options)
        if (lifetime !== undefined) this.#startLifetime(item, lifetime)
        this.#accept(item)
        return Promise.resolve(ACCEPTED)
      }
      const offered = this.#offerDirectly(value, options)
      if (offered === 'accepted') return Promise.resolve(ACCEPTED)
      if (offered !== undefined) return Promise.reject(offered.reason)
      if (this.#exchange.closed) return Promise.reject(closedError())
      const offer = { value, weight, lifetime }
      const result = this.#handleOverflow(offer, options)
      if (result === undefined) {
        try {
          if (followed === NO_WAIT) {
            return Promise.reject(this.#exchange.expireAtOnce(waits.producers))
          }
          if (waits.producers.full) return Promise.reject(this.#exchange.refuse(waits.producers))
          return this.#waitForSpace(offer, followed)
        } finally {
          delivery.run()
        }
      }
      if (result.kind !== 'full') return Promise.resolve(result)
      diagnostics.publish('producer.refused')
      return Promise.reject(new QueueFullError())
    } catch (error) {
      // The queue is closed or deciding, the weight, limits or sources are invalid, or the clock behind
      // the scope's deadline, the time source, the order or the overflow strategy failed.
      return Promise.reject(error)
    }
  }

  whenReady(options?: ReadinessOptions): Promise<void> {
    const { backpressure, expirations, standstill, waits } = this.#exchange
    try {
      standstill.refuseReentry()
      const followed = followedBy(options, this.#exchange.time)
      const weight = this.#announcedWeight(options)
      if (expirations.any && !backpressure.isReady(weight)) this.#exchange.sweep()
      // Reading the sources can run listeners that use the queue.
      const obstacle = interruptionOf(options) ?? this.#exchange.refusal
      if (obstacle !== undefined) return Promise.reject(obstacle.reason)
      if (backpressure.isReady(weight)) return Promise.resolve()
      if (followed === NO_WAIT) return Promise.reject(this.#exchange.expireAtOnce(waits.readiness))
      return this.#waitUntilReady(weight, followed)
    } catch (error) {
      return Promise.reject(error)
    }
  }

  /** @throws {TypeError | RangeError} if the weight is invalid, has no effect or could never fit. */
  #announcedWeight(options: ReadinessOptions | undefined): number {
    const weight = options?.weight
    if (weight === undefined) return 1
    if (this.#weight === undefined) {
      throw new TypeError('weight has no effect on a queue that does not weigh its values')
    }
    return checkedWeight(weight, this.#exchange.bounds)
  }

  /** @throws {TypeError | RangeError} if the limits are invalid or can never take effect. */
  #lifetimeOf(options: TryEnqueueOptions | undefined): Lifetime | undefined {
    const lifetime = lifetimeOf(options)
    if (lifetime === undefined || !this.#exchange.direct) return lifetime
    throw new TypeError('item has no effect on a queue that holds no values')
  }

  /** Takes out expired values if this one would overflow. Producers that already wait use the space first. */
  #makeRoom(weight: number): void {
    const { buffer, expirations, waits } = this.#exchange
    if (!expirations.any) return
    if (waits.producers.first !== undefined || !buffer.fits(weight)) this.#exchange.sweep()
  }

  #isOver(lifetime: Lifetime): boolean {
    const { delivery, expirations } = this.#exchange
    try {
      return expirations.isOver(lifetime)
    } finally {
      // The clock can have interrupted a producer that kept others waiting.
      delivery.run()
    }
  }

  /** Takes a value only to discard it, because it has already expired. */
  #discardExpired(value: T): DiscardedItem {
    const { discards, refusal } = this.#exchange
    if (refusal !== undefined) throw refusal.reason
    discards.add(value, 'expired')
    discards.handle()
    return DISCARDED
  }

  /** @throws {RangeError} if the weight is invalid or could never fit. */
  #weigh(value: T): number {
    const weigh = this.#weight
    if (weigh === undefined) return 1
    return checkedWeight(weigh(value), this.#exchange.bounds)
  }

  /** Places a value that fits if no producer is ahead. The caller has to accept it. */
  #place(value: T, weight: number): Item<T> | undefined {
    const { buffer, refusal, waits } = this.#exchange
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

  #checkInterruption(item: Item<T>, options: WaitOptions): void {
    try {
      this.#exchange.buffer.checkInterruption(item, options)
    } catch (error) {
      this.#exchange.delivery.run()
      throw error
    }
  }

  #startLifetime(item: Item<T>, lifetime: Lifetime): void {
    try {
      this.#exchange.buffer.startLifetime(item, lifetime)
    } catch (error) {
      this.#exchange.delivery.run()
      throw error
    }
  }

  #accept(item: Item<T>): void {
    const { buffer, delivery, diagnostics } = this.#exchange
    buffer.add(item)
    diagnostics.publish('item.enqueued')
    delivery.run()
  }

  /**
   * Handles a value that would have to wait. Returns undefined if it still has
   * to. The caller then runs the delivery, but only once its producer waits.
   * Code that the delivery runs can close the queue or interrupt the call, and
   * only a wait ends for whichever comes first.
   */
  #handleOverflow(offer: Offer<T>, options?: WaitOptions): EnqueueResult | undefined {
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

  #withdraw(producer: Producer<T>, expired = false): void {
    const { delivery, diagnostics, waits } = this.#exchange
    waits.delete(producer)
    diagnostics.publish(expired ? 'producer.expired' : 'producer.interrupted')
    // The value of the next producer can be lighter.
    delivery.run()
  }

  /** Lets a producer join the line. The caller has to run the delivery afterwards. */
  #waitForSpace(
    offer: Offer<T>,
    options: FollowedOptions | undefined,
  ): Promise<AcceptedItem | DiscardedItem> {
    const { diagnostics, waits } = this.#exchange
    // An interruption during construction has no producer to withdraw yet.
    let producer: Producer<T> | undefined = undefined
    const waiter = new Waiter<AcceptedItem | DiscardedItem>(options, () => {
      if (producer !== undefined) this.#withdraw(producer, options?.limit?.expired)
    })
    if (waiter.ended) {
      if (options?.limit?.expired === true) diagnostics.publish('producer.expired')
      return waiter.promise
    }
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

  #waitUntilReady(weight: number, options: FollowedOptions | undefined): Promise<void> {
    const { backpressure, diagnostics, waits } = this.#exchange
    // An interruption during construction has no wait to forget yet.
    let wait: ReadinessWait | undefined = undefined
    const waiter = new Waiter(options, () => {
      if (wait === undefined) return
      waits.delete(wait)
      diagnostics.publish(
        options?.limit?.expired === true ? 'readiness.expired' : 'readiness.interrupted',
      )
    })
    if (waiter.ended) {
      if (options?.limit?.expired === true) diagnostics.publish('readiness.expired')
      return waiter.promise
    }
    // Following the sources reads the caller's clock, which can have used the queue meanwhile.
    const { refusal } = this.#exchange
    if (refusal !== undefined || backpressure.isReady(weight)) {
      if (refusal === undefined) waiter.resolve(() => {})
      else waiter.reject(refusal.reason)
      waiter.release()
      return waiter.promise
    }
    wait = new ReadinessWait(waiter, weight)
    waits.readiness.push(wait)
    backpressure.expect(weight)
    diagnostics.publish('readiness.waiting')
    return waiter.promise
  }
}
