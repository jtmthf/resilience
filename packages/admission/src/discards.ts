import { LinkedQueue, type Linked } from '@resiliencejs/sync/internal'
import type { ItemBuffer } from './item-buffer.js'

/** Why the queue gave up a value: it was disposed, full when another value arrived, or held the value for too long. */
export type DiscardReason = 'disposed' | 'overflow' | 'expired'

export type DiscardHandler<T> = (value: T, reason: DiscardReason) => unknown

interface Discard<T> extends Linked<Discard<T>> {
  readonly value: T
  readonly reason: DiscardReason
}

export interface DiscardObserver {
  discarded(reason: DiscardReason): void
  failed(error: unknown): void
}

/**
 * The values that a queue gave up and has yet to pass to discard handling.
 * Adding them is part of the change that discards them. Handling them runs
 * application code, so it comes after that change.
 */
export class Discards<T> {
  readonly #pending = new LinkedQueue<Discard<T>>()
  readonly #handler: DiscardHandler<T> | undefined
  readonly #observer: DiscardObserver | undefined

  constructor(handler: DiscardHandler<T> | undefined, observer: DiscardObserver | undefined) {
    this.#handler = handler
    this.#observer = observer
  }

  add(value: T, reason: DiscardReason): void {
    if (this.#handler === undefined && this.#observer === undefined) return
    this.#pending.push({ value, reason, previous: undefined, next: undefined })
  }

  /** Empties the buffer of a disposed queue. */
  addBuffered(buffer: ItemBuffer<T>): void {
    for (let item = buffer.first; item !== undefined; item = buffer.first) {
      buffer.delete(item)
      this.add(item.value, 'disposed')
    }
  }

  /**
   * Handles every pending value, in the order they were discarded. A handler
   * can discard more, which are then handled before its call returns.
   */
  handle(): void {
    for (let next = this.#pending.first; next !== undefined; next = this.#pending.first) {
      this.#pending.delete(next)
      this.#observer?.discarded(next.reason)
      this.#pass(next)
    }
  }

  #pass({ value, reason }: Discard<T>): void {
    const handler = this.#handler
    if (handler === undefined) return
    try {
      const returned = handler(value, reason)
      if (returned === undefined) return
      void Promise.resolve(returned).catch((error: unknown) => this.#observer?.failed(error))
    } catch (error) {
      this.#observer?.failed(error)
    }
  }
}
