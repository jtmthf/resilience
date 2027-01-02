import { Duration, MonotonicInstant } from '@resiliencejs/time'
import { ExpiryHeap } from './expiry-heap.js'
import { Expiry, type Item } from './item.js'
import type { Lifetime } from './lifetime.js'
import { timerFor, type SuppliedTime, type SuppliedTimer } from './supplied-time.js'
import type { Standstill } from './standstill.js'
import { WakeUp } from './wake-up.js'

interface ExpirationParts {
  readonly standstill: Standstill
  /** The host's time by default. */
  readonly time: SuppliedTime | undefined
  /** Takes out the values that have expired. */
  readonly onDue: () => void
  /** Receives what the time source or `onDue` throws on a timer, when no call can be told. */
  readonly onFailure: (error: unknown) => void
  /** Runs after each timer. Its clock can have interrupted a producer that kept others waiting. */
  readonly onLooked: () => void
}

/**
 * Which values of a queue expire, and when. One timer covers all of them. It is never due later
 * than the first to expire, but can be earlier after that one has left. There is none after the
 * time source failed on the timer, until another value starts one.
 */
export class Expirations<T> {
  readonly #parts: ExpirationParts
  readonly #heap = new ExpiryHeap<T>()
  #timer: { readonly wakeUp: WakeUp; readonly at: MonotonicInstant } | undefined

  constructor(parts: ExpirationParts) {
    this.#parts = parts
  }

  /** Whether any value that the queue holds can expire. */
  get any(): boolean {
    return this.#heap.size > 0
  }

  get #time(): SuppliedTimer {
    return timerFor('item', this.#parts.time)
  }

  /**
   * Reads the clock, which cannot use the queue meanwhile but can interrupt waits.
   *
   * @throws whatever the clock throws.
   */
  now(): MonotonicInstant {
    const { standstill } = this.#parts
    const previous = standstill.begin('time source')
    try {
      return this.#time.monotonicNow()
    } finally {
      standstill.end(previous)
    }
  }

  /**
   * Whether a value would have expired before the queue could accept it.
   *
   * @throws whatever the clock throws, or an error if the deadline is not on its timeline.
   */
  isOver({ deadline, isZero }: Lifetime): boolean {
    return (deadline !== undefined && MonotonicInstant.compare(deadline, this.now()) <= 0) || isZero
  }

  /**
   * Starts the lifetime of a value that is about to be added, along with a timer if it needs one.
   *
   * @throws whatever the time source throws. Nothing changed then.
   */
  start(item: Item<T>, lifetime: Lifetime): void {
    const now = this.now()
    const expiry = new Expiry(item, lifetime.endFrom(now))
    const { first } = this.#heap
    // Without a timer because starting it failed, the first of the others can be earlier.
    const isFirst = first === undefined || MonotonicInstant.compare(expiry.at, first.at) < 0
    this.#wakeBy(isFirst ? expiry.at : first.at, now)
    item.expiry = expiry
    this.#heap.push(expiry)
  }

  /** Forgets a value that leaves, and the timer with the last one. */
  forget(item: Item<T>): void {
    if (item.expiry === undefined) return
    this.#heap.delete(item.expiry)
    item.expiry = undefined
    if (this.any) return
    const timer = this.#timer
    this.#timer = undefined
    if (timer !== undefined) this.#cancel(timer.wakeUp)
  }

  /** The value to take out next, if any has expired by then. */
  dueAt(now: MonotonicInstant): Item<T> | undefined {
    const { first } = this.#heap
    return first !== undefined && MonotonicInstant.compare(first.at, now) <= 0
      ? first.item
      : undefined
  }

  /** Makes sure that there is a timer for that instant or an earlier one. */
  #wakeBy(at: MonotonicInstant, now: MonotonicInstant): void {
    const previous = this.#timer
    if (previous !== undefined && MonotonicInstant.compare(previous.at, at) <= 0) return
    const wakeUp = new WakeUp(MonotonicInstant.compare(at, now) > 0 ? at.since(now) : Duration.zero)
    this.#schedule(wakeUp)
    this.#timer = { wakeUp, at }
    if (previous !== undefined) this.#cancel(previous.wakeUp)
  }

  #schedule(wakeUp: WakeUp): void {
    const { standstill } = this.#parts
    const previous = standstill.begin('time source')
    try {
      wakeUp.start(this.#time, this.#onWake)
    } finally {
      standstill.end(previous)
    }
  }

  #cancel(wakeUp: WakeUp): void {
    const { standstill } = this.#parts
    const previous = standstill.begin('time source')
    try {
      wakeUp.cancel()
    } finally {
      standstill.end(previous)
    }
  }

  readonly #onWake = (wakeUp: WakeUp): void => {
    // A time source can fail to cancel a timer.
    if (this.#timer?.wakeUp !== wakeUp) return
    this.#timer = undefined
    // A clock can run timers while application code decides, which relies on the values that the
    // queue holds. It answers synchronously, so that is over by the next microtask.
    if (this.#parts.standstill.deciding) void Promise.resolve().then(this.#look)
    else this.#look()
  }

  /** Takes out what is due and starts a timer for the rest. No call can be told of a failure. */
  readonly #look = (): void => {
    try {
      this.#parts.onDue()
      const { first } = this.#heap
      if (first !== undefined) this.#wakeBy(first.at, this.now())
    } catch (error) {
      this.#parts.onFailure(error)
    }
    this.#parts.onLooked()
  }
}
