import { absorbRejection, reportObserverFailure, type DiagnosticOptions } from './diagnostics.js'
import type { LifecycleEvent, LifecycleObserver } from './events.js'

type EventByType = { readonly [Event in LifecycleEvent as Event['type']]: Event }

/**
 * Creates only the event that belongs to the given type. Every custom policy type maps to the
 * same event, so the exact type is also required of the event itself.
 */
type CreateEvent<Type extends keyof EventByType> = () =>
  | (EventByType[Type] & { readonly type: NoInfer<Type> })
  | undefined

export type PublishEvent = <Type extends keyof EventByType>(
  type: Type,
  createEvent: CreateEvent<Type>,
) => void

interface Delivery {
  readonly event: LifecycleEvent
  readonly observers: readonly LifecycleObserver[]
}

const NO_OBSERVERS: readonly LifecycleObserver[] = []

interface EventDeliveryOptions {
  readonly operationId: symbol
  readonly options: DiagnosticOptions
  readonly observers: readonly LifecycleObserver[]
}

/** Gives the events of one operation to its observers, one event at a time. */
export class EventDelivery {
  readonly #operationId: symbol
  readonly #options: DiagnosticOptions
  readonly #observers: readonly LifecycleObserver[]
  #isRunning = false
  /** Events that observers caused while others were being delivered, oldest first. */
  #queue: Delivery[] | undefined

  constructor({ operationId, options, observers }: EventDeliveryOptions) {
    this.#operationId = operationId
    this.#options = options
    this.#observers = observers
  }

  /** Whether an observer is running, so a new event waits until the current stack unwinds. */
  get isRunning(): boolean {
    return this.#isRunning
  }

  #onObserverFailure(eventType: LifecycleEvent['type'], error: unknown): void {
    reportObserverFailure(eventType, {
      options: this.#options,
      error,
      operationId: this.#operationId,
    })
  }

  /** The observers of an event type, asked each time because they can change their minds. */
  interestedIn(type: LifecycleEvent['type']): readonly LifecycleObserver[] {
    const observers = this.#observers
    let interested = 0
    let selected: LifecycleObserver[] | undefined
    for (const [index, observer] of observers.entries()) {
      if (this.#isInterested(observer, type)) {
        interested++
        selected?.push(observer)
      } else selected ??= observers.slice(0, index)
    }
    if (interested === 0) return NO_OBSERVERS
    return selected ?? observers
  }

  #isInterested(observer: LifecycleObserver, type: LifecycleEvent['type']): boolean {
    try {
      const { types } = observer
      return types === undefined || observer.types?.includes(type) === true
    } catch (error) {
      this.#onObserverFailure(type, error)
      return false
    }
  }

  /** Publishes the event unless nobody wants it or creating it fails. */
  publish<Type extends keyof EventByType>(type: Type, createEvent: CreateEvent<Type>): void {
    const observers = this.interestedIn(type)
    if (observers.length === 0) return
    let event: LifecycleEvent
    try {
      const created: LifecycleEvent | undefined = createEvent()
      if (created === undefined) return
      event = Object.freeze(created)
    } catch {
      // A failed event-only projection loses this event, never the outcome.
      return
    }
    if (this.#isRunning) {
      this.#queue ??= []
      this.#queue.push({ event, observers })
      return
    }
    this.#isRunning = true
    try {
      this.#deliver({ event, observers })
      // The queue can grow while it is delivered.
      if (this.#queue) for (const delivery of this.#queue) this.#deliver(delivery)
    } finally {
      this.#queue = undefined
      this.#isRunning = false
    }
  }

  #deliver({ event, observers }: Delivery): void {
    for (const observer of observers) {
      try {
        const returned: unknown = observer.onEvent(event)
        if (returned !== undefined)
          void absorbRejection(returned, (error) => this.#onObserverFailure(event.type, error))
      } catch (error) {
        this.#onObserverFailure(event.type, error)
      }
    }
  }
}
