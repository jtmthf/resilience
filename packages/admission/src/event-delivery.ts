/** Gives events to one handler, one at a time, and keeps its failures away from their source. */
export class EventDelivery<Event extends object> {
  readonly #handler: (event: Event) => void
  #running = false
  /** Events that are held or that the handler caused while it ran, oldest first. */
  readonly #pending: Event[] = []

  constructor(handler: (event: Event) => void) {
    this.#handler = handler
  }

  /** Delivers the event now, or after the one being delivered. Do not mix with {@link hold}. */
  publish(event: Event): void {
    if (this.#running) {
      this.hold(event)
      return
    }
    Object.freeze(event)
    this.#running = true
    this.#deliver(event)
    this.#deliverPending()
  }

  /** Keeps the event for the next {@link flush}, so that its source can finish a change first. */
  hold(event: Event): void {
    this.#pending.push(Object.freeze(event))
  }

  /** Delivers the held events in the order they were added. */
  flush(): void {
    if (this.#running) return
    this.#running = true
    this.#deliverPending()
  }

  #deliverPending(): void {
    // The list can grow while it is delivered.
    for (const next of this.#pending) this.#deliver(next)
    this.#pending.length = 0
    this.#running = false
  }

  #deliver(event: Event): void {
    try {
      const handler = this.#handler
      const returned: unknown = handler(event)
      if (returned !== undefined) void Promise.resolve(returned).catch(() => {})
    } catch {
      // An observer cannot affect the source or later events.
    }
  }
}
