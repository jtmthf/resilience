import { Backpressure } from './backpressure.js'
import { boundsOf, type QueueBounds } from './bounds.js'
import { Delivery } from './delivery.js'
import { Diagnostics } from './diagnostics.js'
import { Discards } from './discards.js'
import { WaitExpiredError, type WaiterLimitError } from './errors.js'
import type { QueueTransitionType } from './events.js'
import { Expirations } from './expirations.js'
import { FairRanking } from './fair-ranking.js'
import { ItemBuffer, type ItemOrder } from './item-buffer.js'
import type { Item } from './item.js'
import { MaxWaits, rejectExpired } from './max-wait.js'
import type { QueueOptions } from './options.js'
import { isFair, type QueueOrder } from './order.js'
import { Ranking } from './ranking.js'
import { ACCEPTED, DISCARDED } from './results.js'
import { Scheduler } from './scheduler.js'
import type { Interruption } from './search.js'
import { Standstill } from './standstill.js'
import {
  closedError,
  Waits,
  type Consumer,
  type EndCause,
  type Producer,
  type Side,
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
  readonly backpressure: Backpressure<T>
  readonly maxWaits: MaxWaits
  readonly expirations: Expirations<T>
  readonly delivery: Delivery = new Delivery(
    () => this.#advance(),
    // Values can expire during a delivery. Handling them runs application code.
    () => this.discards.handle(),
  )
  readonly standstill: Standstill = new Standstill(this.delivery)
  #state: 'open' | 'closed' | 'disposed' = 'open'

  /** `canWait` tells whether the overflow strategy lets producers wait. */
  constructor(options: QueueOptions<T>, canWait: boolean) {
    const { onDiscard, onEvent, order, time } = options
    this.maxWaits = new MaxWaits(time, rejectExpired)
    this.bounds = boundsOf(options, canWait)
    this.waits = new Waits(this.bounds)
    this.expirations = new Expirations({
      standstill: this.standstill,
      time,
      onDue: (): void => this.sweep(),
      onFailure: (error): void => this.diagnostics.expirationFailed(error),
      onLooked: (): void => this.delivery.run(),
    })
    this.buffer = new ItemBuffer(this.bounds, {
      order: order && this.#arrange(order, time),
      expirations: this.expirations,
    })
    this.diagnostics = new Diagnostics(onEvent, this)
    this.discards = new Discards(onDiscard, this.diagnostics.discardObserver)
    this.backpressure = new Backpressure(this, options)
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
    // A delivery in progress would end the waits only after the values were handled.
    this.delivery.run(() => {
      try {
        // These had expired before, even if the timer is late.
        this.#takeExpired()
      } catch {
        // Without a working clock, they count as disposed.
      }
      this.discards.addBuffered(this.buffer)
      this.#endCalls('queue.disposed')
    })
    this.discards.handle()
  }

  /**
   * Takes out the values that have expired and returns whether there were any. They have to be
   * handled afterwards, and waiting producers can use their space. Runs as part of a delivery
   * unless no consumer waits.
   *
   * @throws whatever the clock throws. Nothing changed then, except that it can have interrupted waits.
   */
  expire(): boolean {
    if (!this.#takeExpired()) return false
    if (this.exhausted && this.waits.consumers.first !== undefined) this.#endCalls()
    return true
  }

  /** In a field, so that a call creates no closure. */
  readonly #expireFirst = (): void => {
    this.expire()
  }

  #takeExpired(): boolean {
    const { buffer, discards, expirations } = this
    if (!expirations.any) return false
    const now = expirations.now()
    const first = expirations.dueAt(now)
    for (let item = first; item !== undefined; item = expirations.dueAt(now)) {
      buffer.delete(item)
      discards.add(item.value, 'expired')
    }
    return first !== undefined
  }

  /**
   * Takes out the values that have expired, and lets waiting producers use their space.
   *
   * @throws whatever the clock throws.
   */
  sweep(): void {
    try {
      this.delivery.run(this.#expireFirst)
    } catch (error) {
      // The clock can have interrupted a producer that kept others waiting.
      this.delivery.run()
      throw error
    }
  }

  /** Reports a caller that would exceed the limit and returns the reason to reject it with. */
  refuse(line: WaitingLine<Producer<T>> | WaitingLine<Consumer<T>>): WaiterLimitError {
    this.diagnostics.publish(`${line.side}.refused`)
    return line.limitError()
  }

  /** Reports a caller that must not wait but would have to, and returns the reason to reject it with. */
  expireAtOnce({ side }: { readonly side: Side }): WaitExpiredError {
    this.diagnostics.publish(`${side}.expired`)
    return new WaitExpiredError()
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
    this.resumeWithout(producer)
  }

  /**
   * Runs the delivery if application code interrupted the producer that was first in line, while
   * the queue stood still, and that can help those behind it.
   */
  resumeWithout(previous: Producer<T> | undefined): void {
    const { first } = this.waits.producers
    if (first !== previous && (first !== undefined || this.backpressure.attentive)) {
      this.delivery.run()
    }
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
      return (next !== undefined && next !== producer) || this.backpressure.advance()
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
    if ((selected ?? this.buffer.next)?.expiry !== undefined && !this.#recheck(consumer)) return
    const item = selected ?? this.buffer.next
    if (item === undefined || !this.buffer.stands(item)) return
    this.waits.delete(consumer)
    consumer.give(item.value)
    this.buffer.deliver(item)
    if (this.exhausted) this.#endCalls('item.dequeued')
    else this.diagnostics.publish('item.dequeued')
    waiter.release()
  }

  /** Takes out expired values just before a handoff. Returns whether the consumer still waits. */
  #recheck(consumer: Consumer<T>): boolean {
    try {
      this.expire()
    } catch (error) {
      // Nobody can tell whether the value has expired.
      this.#fail(consumer, error)
    }
    return !consumer.waiter.ended
  }

  /** Lets two waiting callers exchange a value, once both are sure to take part. */
  #introduce(producer: Producer<T>, consumer: Consumer<T>): void {
    // Catching up with the producer can end the other wait.
    if (consumer.waiter.catchUp() || producer.waiter.catchUp() || consumer.waiter.ended) return
    this.pass(producer.value, { producer, consumer })
  }

  #accept(producer: Producer<T>): void {
    const { waiter, value, weight, lifetime } = producer
    // Catching up reads the caller's clock, which can take the space without ending the wait.
    if (waiter.catchUp() || !this.buffer.fits(weight)) return
    let item: Item<T>
    try {
      if (lifetime !== undefined && this.expirations.isOver(lifetime)) {
        this.#discardLate(producer)
        return
      }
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
    if (lifetime !== undefined && !waiter.ended) {
      try {
        this.buffer.startLifetime(item, lifetime)
      } catch (error) {
        this.#fail(producer, error)
        return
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

  /** Takes the value of a producer whose turn came only once the value had expired. */
  #discardLate(producer: Producer<T>): void {
    const { waiter, value } = producer
    if (waiter.ended) return
    this.waits.delete(producer)
    waiter.resolve(() => DISCARDED)
    this.discards.add(value, 'expired')
    waiter.release()
  }

  /**
   * Ends a wait whose turn came but failed: the value of a producer could not be placed, or the
   * clock could not tell whether that for a consumer has expired. No other call did anything wrong.
   */
  #fail(wait: Wait<T>, error: unknown): void {
    const { side, waiter } = wait
    if (waiter.ended) return
    this.waits.delete(wait)
    waiter.reject(error)
    this.diagnostics.publish(`${side}.failed`)
    waiter.release()
  }

  /**
   * Ends the calls that a closed queue cannot satisfy. Deadlines that had passed
   * come first, with whatever their listeners do. Then all the calls end before
   * observers hear of the transition that caused it, because they could interrupt
   * them. Runs as part of a delivery, so that nothing is handed over meanwhile. Without
   * a cause, values have expired, which is reported as they are handled.
   */
  #endCalls(cause?: QueueTransitionType): void {
    for (const { waiter } of this.waits.toArray()) waiter.catchUp()
    this.delivery.endSearch()
    const consumers = this.exhausted ? this.waits.consumers.toArray() : []
    const { producers, readiness } = this.waits
    const ended = [...producers.toArray(), ...readiness.toArray(), ...consumers]
    // They all leave before observers run, because the queue cannot serve an ended one.
    this.waits.end(ended, this.endCause)
    // A listener that disposed the queue has already ended everything and reported that.
    const isReported = cause === 'queue.closed' && this.#state === 'disposed'
    if (cause !== undefined && !isReported) this.diagnostics.publish(cause)
    this.#report(ended, 'closed')
  }

  #report(waits: readonly Wait<T>[], transition: 'closed' | 'failed' | 'interrupted'): void {
    for (const { side, waiter } of waits) {
      this.diagnostics.publish(`${side}.${transition}`)
      waiter.release()
    }
  }
}
