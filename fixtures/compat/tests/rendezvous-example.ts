import { Queue } from '@resiliencejs/admission'
import type { WaitOptions } from '@resiliencejs/sync'

export interface Order {
  readonly id: string
}

/** Hands orders straight to couriers. An order never waits here without someone being responsible for it. */
export class Dispatch {
  readonly #orders = new Queue<Order>({
    capacity: { count: 0 },
    // How many callers may wait for a courier.
    waiters: { producers: 2 },
  })

  /** Resolves once a courier has the order. If it rejects, none has, and the caller can assign it elsewhere. */
  async assign(order: Order, options?: WaitOptions): Promise<void> {
    await this.#orders.enqueue(order, options)
  }

  /** Assigns the order only if a courier is free now. */
  tryAssign(order: Order): boolean {
    return this.#orders.tryEnqueue(order).kind === 'accepted'
  }

  /** Delivers one order after another until the dispatch closes. */
  async work(deliver: (order: Order) => Promise<void>, options?: WaitOptions): Promise<void> {
    for await (const order of this.#orders.items(options)) await deliver(order)
  }

  /** Refuses new orders, including those of waiting callers. */
  close(): void {
    this.#orders.close()
  }
}
