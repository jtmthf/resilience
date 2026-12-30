/** Counts taken at one moment. They do not follow later changes. */
export interface QueueSnapshot {
  /** Values that the queue owns. */
  readonly buffered: number
  /** Callers of `dequeue()` that have yet to receive a value or be interrupted. */
  readonly waitingConsumers: number
}

export type QueueEventType =
  | 'item.enqueued'
  | 'item.dequeued'
  | 'consumer.waiting'
  | 'consumer.interrupted'

/** One transition, with the counts it left. It never carries the value. */
export interface QueueEvent extends QueueSnapshot {
  readonly type: QueueEventType
}

export type QueueEventHandler = (event: QueueEvent) => void

/** Gives events to one handler, one at a time, and keeps its failures away from the queue. */
export class QueueEvents {
  readonly #handler: QueueEventHandler
  #running = false
  /** Events that the handler caused while it ran, oldest first. */
  readonly #pending: QueueEvent[] = []

  constructor(handler: QueueEventHandler) {
    this.#handler = handler
  }

  publish(event: QueueEvent): void {
    Object.freeze(event)
    if (this.#running) {
      this.#pending.push(event)
      return
    }
    this.#running = true
    this.#deliver(event)
    // The list can grow while it is delivered.
    for (const next of this.#pending) this.#deliver(next)
    this.#pending.length = 0
    this.#running = false
  }

  #deliver(event: QueueEvent): void {
    try {
      const handler = this.#handler
      const returned: unknown = handler(event)
      if (returned !== undefined) void Promise.resolve(returned).catch(() => {})
    } catch {
      // An observer cannot affect the queue or later events.
    }
  }
}
