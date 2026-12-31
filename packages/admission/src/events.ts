/** The state at one moment. It does not follow later changes. */
export interface QueueSnapshot {
  /** Values that the queue owns. */
  readonly buffered: number
  /** Callers of `dequeue()` and iterators that have yet to receive a value or stop waiting. */
  readonly waitingConsumers: number
  /** Whether the queue refuses new values. Those still buffered can be dequeued. */
  readonly closed: boolean
}

export type QueueTransitionType =
  | 'item.enqueued'
  | 'item.dequeued'
  | 'item.discarded'
  | 'consumer.waiting'
  | 'consumer.interrupted'
  | 'consumer.closed'
  | 'queue.closed'
  | 'queue.disposed'

/** One transition, with the state it left. It never carries the value. */
export interface QueueTransition extends QueueSnapshot {
  readonly type: QueueTransitionType
}

/** `onDiscard` threw or its promise rejected. The value is still discarded. */
export interface DiscardFailure extends QueueSnapshot {
  readonly type: 'discard.failed'
  readonly error: unknown
}

export type QueueEvent = QueueTransition | DiscardFailure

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
