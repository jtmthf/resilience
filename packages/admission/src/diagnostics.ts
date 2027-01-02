import type { DiscardObserver, DiscardReason } from './discards.js'
import { EventDelivery } from './event-delivery.js'
import type { QueueEvent, QueueEventHandler, QueueSnapshot, QueueTransitionType } from './events.js'

interface QueueParts {
  readonly buffer: {
    readonly count: number
    readonly weight: number
    readonly groups: number
    readonly failure: object | undefined
  }
  readonly waits: {
    readonly producers: { readonly length: number }
    readonly consumers: { readonly length: number }
    readonly readiness: { readonly length: number }
  }
  readonly backpressure: { readonly paused: boolean }
  readonly closed: boolean
}

/** Tells applications about one queue. It creates events only if there is a handler for them. */
export class Diagnostics implements DiscardObserver {
  readonly #events: EventDelivery<QueueEvent> | undefined
  readonly #parts: QueueParts

  constructor(handler: QueueEventHandler | undefined, parts: QueueParts) {
    this.#events = handler && new EventDelivery(handler)
    this.#parts = parts
  }

  /** The observer of discards, if anyone receives its events. */
  get discardObserver(): DiscardObserver | undefined {
    return this.#events && this
  }

  snapshot(): QueueSnapshot {
    const { backpressure, buffer, waits, closed } = this.#parts
    return {
      buffered: buffer.count,
      bufferedWeight: buffer.weight,
      waitingProducers: waits.producers.length,
      waitingConsumers: waits.consumers.length,
      waitingForReadiness: waits.readiness.length,
      intakePaused: backpressure.paused,
      activeGroups: buffer.groups,
      closed,
      failed: buffer.failure !== undefined,
    }
  }

  publish(type: QueueTransitionType): void {
    if (this.#events === undefined) return
    const { backpressure, buffer, waits, closed } = this.#parts
    // Spreading a snapshot would make each event noticeably slower.
    this.#events.publish({
      type,
      buffered: buffer.count,
      bufferedWeight: buffer.weight,
      waitingProducers: waits.producers.length,
      waitingConsumers: waits.consumers.length,
      waitingForReadiness: waits.readiness.length,
      intakePaused: backpressure.paused,
      activeGroups: buffer.groups,
      closed,
      failed: buffer.failure !== undefined,
    })
  }

  discarded(reason: DiscardReason): void {
    this.publish(reason === 'expired' ? 'item.expired' : 'item.discarded')
  }

  schedulerFailed(error: unknown): void {
    this.#events?.publish({ type: 'scheduler.failed', error, ...this.snapshot() })
  }

  expirationFailed(error: unknown): void {
    this.#events?.publish({ type: 'expiration.failed', error, ...this.snapshot() })
  }

  failed(error: unknown): void {
    this.#events?.publish({ type: 'discard.failed', error, ...this.snapshot() })
  }
}
