import type { WaitOptions } from '@resiliencejs/sync'
import { interruptionOf, Waiter } from '@resiliencejs/sync/internal'
import type { Exchange } from './exchange.js'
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
    options: WaitOptions | undefined,
    receiver: Receiver<T, Result>,
  ): Promise<Result> {
    const { standstill, waits } = this.#exchange
    try {
      standstill.refuseReentry()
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
      if (!this.#exchange.exhausted) {
        if (waits.consumers.full) return Promise.reject(this.#exchange.refuse(waits.consumers))
        return this.#waitForValue(options, receiver)
      }
      const { exhausted } = receiver
      return exhausted === undefined || this.#exchange.endCause === 'disposed'
        ? Promise.reject(closedError())
        : Promise.resolve(exhausted)
    } catch (error) {
      return Promise.reject(error)
    }
  }

  items(options?: WaitOptions): QueueIterator<T> {
    const iteration = new Iteration<T>()
    return iteratorOf(iteration, {
      next: () => this.receive(options, iteration),
      leave: (waits) => {
        this.#exchange.waits.end(waits, 'left')
        this.#exchange.report(waits, 'interrupted')
      },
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
    const item = buffer.next
    if (item === undefined) return undefined
    buffer.delete(item)
    diagnostics.publish('item.dequeued')
    if (waits.producers.first !== undefined) delivery.run()
    return item
  }

  /** Takes the value of a producer for a call that has no wait to end. */
  readonly #passToCaller = (producer: Producer<T>): void => {
    this.#exchange.pass(producer.value, { producer })
  }

  #withdraw(consumer: Consumer<T>): void {
    const { diagnostics, waits } = this.#exchange
    waits.delete(consumer)
    diagnostics.publish('consumer.interrupted')
  }

  #waitForValue<Result>(
    options: WaitOptions | undefined,
    receiver: Receiver<T, Result>,
  ): Promise<Result> {
    const { delivery, diagnostics, waits } = this.#exchange
    // An interruption during construction has no consumer to withdraw yet.
    let consumer: Consumer<T> | undefined = undefined
    const waiter = new Waiter<Result>(options, () => {
      if (consumer !== undefined) this.#withdraw(consumer)
    })
    if (waiter.ended) return waiter.promise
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
    consumer = wait
    waits.consumers.push(consumer)
    consumer.siblings?.add(consumer)
    diagnostics.publish('consumer.waiting')
    delivery.run()
    return waiter.promise
  }
}
