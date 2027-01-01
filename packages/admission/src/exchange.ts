import { boundsOf, type QueueBounds } from './bounds.js'
import { Delivery } from './delivery.js'
import { Diagnostics } from './diagnostics.js'
import { Discards } from './discards.js'
import type { WaiterLimitError } from './errors.js'
import type { QueueTransitionType } from './events.js'
import { FairRanking } from './fair-ranking.js'
import { ItemBuffer, type ItemOrder } from './item-buffer.js'
import type { Item } from './item.js'
import type { QueueOptions } from './options.js'
import { isFair, type QueueOrder } from './order.js'
import { Ranking } from './ranking.js'
import { ACCEPTED } from './results.js'
import { Scheduler } from './scheduler.js'
import type { Interruption } from './search.js'
import { Standstill } from './standstill.js'
import {
  closedError,
  Waits,
  type Consumer,
  type EndCause,
  type Producer,
  type Wait,
  type WaitingLine,
} from './waits.js'

/**
 * What one queue holds and who waits on it. Moves values between them, one step
 * at a time, and ends the waits that a closed queue cannot satisfy. The two
 * sides of the queue share it.
 */
export class Exchange<T> {
  readonly bounds: QueueBounds
  readonly buffer: ItemBuffer<T>
  readonly waits: Waits<T>
  readonly diagnostics: Diagnostics
  readonly discards: Discards<T>
  readonly delivery: Delivery = new Delivery(() => this.#advance())
  readonly standstill: Standstill = new Standstill(this.delivery)
  #state: 'open' | 'closed' | 'disposed' = 'open'

  /** `canWait` tells whether the overflow strategy lets producers wait. */
  constructor(options: QueueOptions<T>, canWait: boolean) {
    const { onDiscard, onEvent, order, time } = options
    this.bounds = boundsOf(options, canWait)
    this.waits = new Waits(this.bounds)
    this.buffer = new ItemBuffer(this.bounds, order && this.#arrange(order, time))
    this.diagnostics = new Diagnostics(onEvent, {
      buffer: this.buffer,
      waits: this.waits,
      isClosed: (): boolean => this.closed,
    })
    this.discards = new Discards(onDiscard, this.diagnostics.discardObserver)
  }

  #arrange(order: QueueOrder<T>, time: QueueOptions<T>['time']): ItemOrder<T> {
    const { standstill } = this
    if (order.schedule === undefined) {
      const parts = { standstill, clock: time }
      return isFair(order) ? new FairRanking(order, parts) : new Ranking(order, parts)
    }
    return new Scheduler(order, {
      standstill,
      time,
      consumers: this.waits.consumers,
      isClosed: (): boolean => this.closed,
      onWake: () => this.delivery.run(),
    })
  }

  get closed(): boolean {
    return this.#state !== 'open'
  }

  /** Why the queue takes no more values. */
  get refusal(): Interruption | undefined {
    return this.closed ? { reason: closedError() } : this.buffer.failure
  }

  /** Whether producers hand values straight to consumers, because the queue has no buffer. */
  get direct(): boolean {
    return this.bounds.count === 0
  }

  /** Whether no value is left and none can follow. Nothing can change this. */
  get exhausted(): boolean {
    return this.closed && this.buffer.first === undefined
  }

  get endCause(): EndCause {
    return this.#state === 'disposed' ? 'disposed' : 'closed'
  }

  close(): void {
    this.standstill.refuseReentry()
    if (this.closed) return
    this.#state = 'closed'
    // A scheduler can decide otherwise now that nothing else will arrive.
    this.buffer.forgetChoice()
    // A delivery in progress would end the waits only later, when an interruption could come first.
    this.delivery.run(() => this.#endCalls('queue.closed'))
  }

  dispose(): void {
    this.standstill.refuseReentry()
    if (this.#state === 'disposed' || this.exhausted) return
    this.#state = 'disposed'
    this.discards.addBuffered(this.buffer)
    // A delivery in progress would end the waits only after the values were handled.
    this.delivery.run(() => this.#endCalls('queue.disposed'))
    this.discards.handle()
  }

  /** Reports a caller that would exceed the limit and returns the reason to reject it with. */
  refuse(line: WaitingLine<Producer<T>> | WaitingLine<Consumer<T>>): WaiterLimitError {
    this.diagnostics.publish(`${line.side}.refused`)
    return line.limitError()
  }

  /** Ends the waits of a consumer that left. */
  leave(waits: readonly Consumer<T>[]): void {
    this.waits.end(waits, 'left')
    this.forgetIdleChoice()
    this.#report(waits, 'interrupted')
  }

  /** Cancels an idle wake-up and resumes delivery if cancellation unblocked a producer. */
  forgetIdleChoice(): void {
    const producer = this.waits.producers.first
    this.buffer.forgetIdleChoice()
    const next = this.waits.producers.first
    if (next !== undefined && next !== producer) this.delivery.run()
  }

  /** Moves a value straight to its consumer. A side that made an immediate call has no wait to end. */
  pass(
    value: T,
    { producer, consumer }: { readonly producer?: Producer<T>; readonly consumer?: Consumer<T> },
  ): void {
    if (producer !== undefined) this.waits.delete(producer)
    if (consumer !== undefined) this.waits.delete(consumer)
    producer?.waiter.resolve(() => ACCEPTED)
    consumer?.give(value)
    this.diagnostics.publish('item.enqueued')
    this.diagnostics.publish('item.dequeued')
    producer?.waiter.release()
    consumer?.waiter.release()
  }

  /**
   * Passes a value to a waiting consumer or accepts that of a waiting producer.
   * Returns false if there is nothing to do, as on a closed queue without values,
   * where nobody waits.
   */
  #advance(): boolean {
    const consumer = this.waits.consumers.first
    if (consumer !== undefined && this.#prepare()) {
      this.#handOver(consumer)
      return true
    }
    // Only now, because the scheduler can have interrupted a producer.
    const producer = this.waits.producers.first
    if (producer !== undefined && this.buffer.fits(producer.weight)) this.#accept(producer)
    else if (this.direct && producer !== undefined && consumer !== undefined) {
      this.#introduce(producer, consumer)
    } else {
      // The scheduler can have interrupted the last consumer.
      this.buffer.forgetIdleChoice()
      const next = this.waits.producers.first
      return next !== undefined && next !== producer
    }
    return true
  }

  /** Whether a value can go to the first consumer. No call asked for this, so a failure ends every wait. */
  #prepare(): boolean {
    try {
      return this.buffer.prepare()
    } catch (error) {
      this.#abandon(error)
      return false
    }
  }

  /** Ends every wait, because the scheduler failed. The queue and its producers keep their values. */
  #abandon(error: unknown): void {
    this.buffer.failScheduler(error)
    // Deadlines that had passed come first, as when the queue closes.
    for (const { waiter } of this.waits.toArray()) waiter.catchUp()
    const ended = this.waits.toArray()
    for (const wait of ended) {
      this.waits.delete(wait)
      wait.waiter.reject(error)
    }
    this.diagnostics.schedulerFailed(error)
    this.#report(ended, 'failed')
  }

  #handOver(consumer: Consumer<T>): void {
    const { waiter } = consumer
    // The value stays in the queue until the consumer is sure to receive it. Catching up reads the
    // caller's clock, which can change what comes next without ending the wait. What a scheduler
    // selected still goes to this consumer, unless it left.
    const selected = this.buffer.scheduled ? this.buffer.next : undefined
    if (waiter.catchUp()) return
    const item = selected ?? this.buffer.next
    if (item === undefined || !this.buffer.stands(item)) return
    this.waits.delete(consumer)
    consumer.give(item.value)
    this.buffer.deliver(item)
    if (this.exhausted) this.#endCalls('item.dequeued')
    else this.diagnostics.publish('item.dequeued')
    waiter.release()
  }

  /** Lets two waiting callers exchange a value, once both are sure to take part. */
  #introduce(producer: Producer<T>, consumer: Consumer<T>): void {
    // Catching up with the producer can end the other wait.
    if (consumer.waiter.catchUp() || producer.waiter.catchUp() || consumer.waiter.ended) return
    this.pass(producer.value, { producer, consumer })
  }

  #accept(producer: Producer<T>): void {
    const { waiter, value, weight } = producer
    // Catching up reads the caller's clock, which can take the space without ending the wait.
    if (waiter.catchUp() || !this.buffer.fits(weight)) return
    let item: Item<T>
    try {
      item = this.buffer.place(value, weight)
    } catch (error) {
      this.#fail(producer, error)
      return
    }
    // Ranking the value can interrupt its producer. A scheduler can also move its deadline.
    if (this.buffer.scheduled && !waiter.ended) {
      const previous = this.standstill.begin('scheduler')
      try {
        waiter.catchUp()
      } finally {
        this.standstill.end(previous)
      }
    }
    if (waiter.ended) {
      this.buffer.withdraw(item)
      return
    }
    this.waits.delete(producer)
    waiter.resolve(() => ACCEPTED)
    this.buffer.add(item)
    this.diagnostics.publish('item.enqueued')
    waiter.release()
  }

  /** Ends the wait of a producer whose value could not be placed. The call that made space did nothing wrong. */
  #fail(producer: Producer<T>, error: unknown): void {
    const { waiter } = producer
    if (waiter.ended) return
    this.waits.delete(producer)
    waiter.reject(error)
    this.diagnostics.publish('producer.failed')
    waiter.release()
  }

  /**
   * Ends the calls that a closed queue cannot satisfy. Deadlines that had passed
   * come first, with whatever their listeners do. Then all the calls end before
   * observers hear of the transition that caused it, because they could interrupt
   * them. Runs as part of a delivery, so that nothing is handed over meanwhile.
   */
  #endCalls(cause: QueueTransitionType): void {
    for (const { waiter } of this.waits.toArray()) waiter.catchUp()
    this.delivery.endSearch()
    const consumers = this.exhausted ? this.waits.consumers.toArray() : []
    const ended = [...this.waits.producers.toArray(), ...consumers]
    // They all leave before observers run, because the queue cannot serve an ended one.
    this.waits.end(ended, this.endCause)
    // A listener that disposed the queue has already ended everything and reported that.
    if (cause !== 'queue.closed' || this.#state !== 'disposed') this.diagnostics.publish(cause)
    this.#report(ended, 'closed')
  }

  #report(waits: readonly Wait<T>[], transition: 'closed' | 'failed' | 'interrupted'): void {
    for (const { side, waiter } of waits) {
      this.diagnostics.publish(`${side}.${transition}`)
      waiter.release()
    }
  }
}
