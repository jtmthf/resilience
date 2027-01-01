import type { WaitOptions } from '@resiliencejs/sync'
import { interruptionOf, Waiter } from '@resiliencejs/sync/internal'
import type { Exchange } from './exchange.js'
import type { Item } from './item.js'
import { followedBy, NO_WAIT, type FollowedOptions, type QueueWaitOptions } from './max-wait.js'
import { CLOSED, EMPTY, type DequeueResult } from './results.js'
import { Search, type Interruption } from './search.js'
import {
  closedError,
  DEQUEUE,
  Iteration,
  iteratorOf,
  ReceiverWait,
  type Consumer,
  type Producer,
  type QueueIterator,
  type Receiver,
  type Weighed,
} from './waits.js'

/** The side of a queue that consumers use. */
export class Outlet<T> {
  readonly #exchange: Exchange<T>

  constructor(exchange: Exchange<T>) {
    this.#exchange = exchange
  }

  tryDequeue(): DequeueResult<T> {
    this.#exchange.standstill.refuseReentry()
    const taken = this.#take()
    if (taken !== undefined && 'value' in taken) return DEQUEUE.item(taken.value)
    return this.#exchange.exhausted ? CLOSED : EMPTY
  }

  receive<Result>(
    options: QueueWaitOptions | undefined,
    receiver: Receiver<T, Result>,
  ): Promise<Result> {
    const { standstill, waits } = this.#exchange
    try {
      standstill.refuseReentry()
      if (receiver.left !== undefined) return Promise.resolve(receiver.left)
      const followed = followedBy(options, this.#exchange.time)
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
      if (!this.#exchange.exhausted) {
        if (followed === NO_WAIT) return this.#endAtOnce(options, receiver)
        if (waits.consumers.full) return Promise.reject(this.#exchange.refuse(waits.consumers))
        return this.#waitForValue(followed, receiver)
      }
      const { exhausted } = receiver
      return exhausted === undefined || this.#exchange.endCause === 'disposed'
        ? Promise.reject(closedError())
        : Promise.resolve(exhausted)
    } catch (error) {
      return Promise.reject(error)
    }
  }

  items(options?: QueueWaitOptions): QueueIterator<T> {
    const iteration = new Iteration<T>()
    return iteratorOf(iteration, {
      next: () => this.receive(options, iteration),
      leave: (waits) => this.#exchange.leave(waits),
    })
  }

  /** Takes a value if that needs no wait, or returns what interrupted the search for one. */
  #take(
    receiver?: Receiver<T, unknown>,
    options?: WaitOptions,
  ): Weighed<T> | Interruption | undefined {
    const { buffer, delivery, diagnostics, waits } = this.#exchange
    // While values are being delivered, those left are for the consumers that already wait.
    if (waits.consumers.first !== undefined) return undefined
    if (this.#exchange.direct) {
      if (!delivery.canMeet(waits.producers)) return undefined
      const search = new Search<Producer<T>>(this.#passToCaller, options)
      search.caller = receiver
      return delivery.meet(waits.producers, search) ?? search.interruption
    }
    const isPlain = !buffer.scheduled && buffer.next?.expiry === undefined
    const item = isPlain ? buffer.next : this.#choose(receiver, options)
    if (item === undefined || 'reason' in item) return item
    buffer.deliver(item)
    diagnostics.publish('item.dequeued')
    if (waits.producers.first !== undefined) delivery.run()
    return item
  }

  /**
   * Finds the next value, by the scheduler if there is one, until it stands and has not expired.
   * Returns what interrupted the call if anything did.
   * Undefined if there is nothing to deliver, the call left or others are ahead of it now.
   */
  #choose(
    receiver: Receiver<T, unknown> | undefined,
    options: WaitOptions | undefined,
  ): Item<T> | Interruption | undefined {
    const { buffer } = this.#exchange
    for (;;) {
      const item = buffer.scheduled ? this.#select() : buffer.next
      if (item !== undefined) {
        // The scheduler can have interrupted the call.
        const obstacle = this.#obstacle(receiver, options)
        if (obstacle !== undefined) return obstacle === 'yield' ? undefined : obstacle
        // Other calls can have taken the value, or one that ended the turn of its group.
        if (buffer.scheduled ? !buffer.stands(item) : item !== buffer.next) continue
        if (item.expiry === undefined) return item
      }
      // Nothing but the clock runs between this last look and the handoff.
      if (!this.#expire(item !== undefined)) return item
      // Listeners and discard handling can have used the queue. A consumer that joined relies on
      // the choice of the scheduler, so only a call that nobody is ahead of may ask for another.
      const obstacle = this.#obstacle(receiver, options)
      if (obstacle !== undefined) return obstacle === 'yield' ? undefined : obstacle
    }
  }

  /** Ends a call that found nothing and must not wait. */
  #endAtOnce<Result>(
    options: WaitOptions | undefined,
    receiver: Receiver<T, Result>,
  ): Promise<Result> {
    // The scheduler or clock can have interrupted the call, which listeners can make the caller leave.
    const interruption = interruptionOf(options)
    if (receiver.left !== undefined) return Promise.resolve(receiver.left)
    const { waits } = this.#exchange
    return Promise.reject(
      interruption === undefined
        ? this.#exchange.expireAtOnce(waits.consumers)
        : interruption.reason,
    )
  }

  /**
   * What keeps a call from taking a value after application code ran: an interruption, or that it
   * left or others are ahead of it. Finding out can run listeners that use the queue.
   */
  #obstacle(
    receiver: Receiver<T, unknown> | undefined,
    options: WaitOptions | undefined,
  ): Interruption | 'yield' | undefined {
    const interruption = interruptionOf(options)
    if (interruption !== undefined) return interruption
    const { length } = this.#exchange.waits.consumers
    return length > 0 || receiver?.left !== undefined ? 'yield' : undefined
  }

  /**
   * Takes out expired values and lets waiting producers use their space. Returns whether there were any.
   * If not, and the call has `found` a value, nothing else runs before it takes that.
   */
  #expire(found: boolean): boolean {
    const { delivery, waits } = this.#exchange
    const producer = waits.producers.first
    let expired = false
    try {
      expired = this.#exchange.expire()
    } catch (error) {
      delivery.run()
      throw error
    }
    // The clock can have interrupted a producer that kept others waiting.
    const next = waits.producers.first
    if (expired || (!found && next !== undefined && next !== producer)) delivery.run()
    return expired
  }

  /** Asks the scheduler, which can interrupt a producer that kept others waiting. */
  #select(): Item<T> | undefined {
    const { buffer, delivery, waits } = this.#exchange
    const producer = waits.producers.first
    try {
      return buffer.select()
    } finally {
      const next = waits.producers.first
      if (next !== undefined && next !== producer) delivery.run()
    }
  }

  /** Takes the value of a producer for a call that has no wait to end. */
  readonly #passToCaller = (producer: Producer<T>): void => {
    this.#exchange.pass(producer.value, { producer })
  }

  #withdraw(consumer: Consumer<T>, expired = false): void {
    const { diagnostics, waits } = this.#exchange
    waits.delete(consumer)
    this.#exchange.forgetIdleChoice()
    diagnostics.publish(expired ? 'consumer.expired' : 'consumer.interrupted')
  }

  /**
   * Lets the scheduler choose for a consumer that is about to join the line, so that a
   * failure is its own. Returns whether it can still join.
   */
  #prepare(consumer: Consumer<T>, receiver: { readonly left: unknown }): boolean {
    const { buffer, delivery, waits } = this.#exchange
    const { waiter } = consumer
    try {
      if (waits.consumers.first === undefined) buffer.prepare(true)
    } catch (error) {
      waiter.reject(error)
    }
    // The scheduler can have interrupted the call, or made its iterator leave.
    if (!waiter.ended && receiver.left !== undefined) consumer.end('left')
    if (!waiter.ended) return true
    waiter.release()
    buffer.forgetIdleChoice()
    // It can have interrupted a producer that kept others waiting too.
    delivery.run()
    return false
  }

  #waitForValue<Result>(
    options: FollowedOptions | undefined,
    receiver: Receiver<T, Result>,
  ): Promise<Result> {
    const { buffer, delivery, diagnostics, waits } = this.#exchange
    // An interruption during construction has no consumer to withdraw yet.
    let consumer: Consumer<T> | undefined = undefined
    const waiter = new Waiter<Result>(options, () => {
      if (consumer !== undefined) this.#withdraw(consumer, options?.limit?.expired)
    })
    if (waiter.ended) {
      if (options?.limit?.expired === true) diagnostics.publish('consumer.expired')
      return waiter.promise
    }
    // Following the sources reads the caller's clock, which can have used the queue meanwhile.
    const { left } = receiver
    if (left !== undefined) {
      waiter.resolve(() => left)
      waiter.release()
      return waiter.promise
    }
    const wait = new ReceiverWait(waiter, receiver)
    if (this.#exchange.exhausted || waits.consumers.full) {
      if (this.#exchange.exhausted) wait.end(this.#exchange.endCause)
      else waiter.reject(this.#exchange.refuse(waits.consumers))
      waiter.release()
      return waiter.promise
    }
    if (buffer.scheduled && !this.#prepare(wait, receiver)) return waiter.promise
    consumer = wait
    waits.consumers.push(consumer)
    consumer.siblings?.add(consumer)
    diagnostics.publish('consumer.waiting')
    delivery.run()
    return waiter.promise
  }
}
