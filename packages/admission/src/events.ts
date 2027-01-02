/** The state at one moment. It does not follow later changes. */
export interface QueueSnapshot {
  /** Values that the queue owns. */
  readonly buffered: number
  /** What those values weigh together. Equal to their number if the queue does not weigh them. */
  readonly bufferedWeight: number
  /** Callers of `enqueue()` whose value neither the queue nor a consumer has accepted. They still own it. */
  readonly waitingProducers: number
  /** Callers of `dequeue()` and iterators that have yet to receive a value or stop waiting. */
  readonly waitingConsumers: number
  /** Callers of `whenReady()` that have yet to be told or stop waiting. They reserve nothing. */
  readonly waitingForReadiness: number
  /**
   * Whether the queue asks producers to pause, because it reached a high mark of its `watermarks` and is not
   * yet down to the low ones. It accepts values regardless. Once the queue is closed or its scheduler
   * failed, this stays as the last `intake.paused` or `intake.resumed` event said.
   */
  readonly intakePaused: boolean
  /** Groups that have values in the queue. Zero without `order.fairBy`. */
  readonly activeGroups: number
  /** Whether the queue refuses new values. Those still buffered can be dequeued. */
  readonly closed: boolean
  /**
   * Whether `order.schedule` failed when no call could be told. The queue then keeps
   * its values. Until it is disposed, calls to dequeue fail with the same error. So do
   * calls to enqueue until it is closed.
   */
  readonly failed: boolean
}

export type QueueTransitionType =
  | 'item.enqueued'
  | 'item.dequeued'
  | 'item.discarded'
  | 'item.expired'
  | 'producer.waiting'
  | 'producer.interrupted'
  | 'producer.expired'
  | 'producer.closed'
  | 'producer.failed'
  | 'producer.refused'
  | 'consumer.waiting'
  | 'consumer.interrupted'
  | 'consumer.expired'
  | 'consumer.closed'
  | 'consumer.failed'
  | 'consumer.refused'
  | 'readiness.waiting'
  | 'readiness.reached'
  | 'readiness.interrupted'
  | 'readiness.expired'
  | 'readiness.closed'
  | 'readiness.failed'
  | 'intake.paused'
  | 'intake.resumed'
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

/** `order.schedule` failed when no call could be told, so every wait ended with this error. */
export interface SchedulerFailure extends QueueSnapshot {
  readonly type: 'scheduler.failed'
  readonly error: unknown
}

/**
 * The time source failed on the timer for expired values, so there is no timer now. Values that
 * are left stay until a call needs their space or would receive one, or until a later value
 * that can expire starts a timer. Expired ones are never delivered.
 */
export interface ExpirationFailure extends QueueSnapshot {
  readonly type: 'expiration.failed'
  readonly error: unknown
}

export type QueueEvent = QueueTransition | DiscardFailure | SchedulerFailure | ExpirationFailure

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
