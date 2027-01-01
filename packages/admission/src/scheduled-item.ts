import type { Duration, Timer, TimerHandle } from '@resiliencejs/time'
import type { Award, Group } from './fairness.js'
import type { Item } from './item.js'
import type { ScheduledEntry } from './schedule.js'

/** A valid decision to decide again after a delay. Owns the timer once one is needed. */
export class WakeUp {
  readonly kind = 'wake'
  readonly delay: Duration
  #timer: TimerHandle | 'fired' | undefined

  constructor(delay: Duration) {
    this.delay = delay
  }

  get started(): boolean {
    return this.#timer !== undefined && this.#timer !== 'fired'
  }

  get fired(): boolean {
    return this.#timer === 'fired'
  }

  /** @throws whatever the time source throws. There is no timer then. */
  start(time: Timer, onWake: (wakeUp: WakeUp) => void): void {
    const timer = time.schedule(this.delay, () => {
      this.#timer = 'fired'
      onWake(this)
    })
    if (this.fired) throw new RangeError('Expected a wake-up on a later timer turn')
    this.#timer = timer
  }

  cancel(): void {
    const timer = this.#timer
    this.#timer = undefined
    try {
      if (timer !== 'fired') timer?.cancel()
    } catch {
      // The change that made the timer needless took effect. The timer has none if it still fires.
    }
  }
}

/** A valid decision, with the item in place of its entry. */
export type Choice<T> =
  | { readonly kind: 'select'; readonly item: ScheduledItem<T>; readonly award?: Award<undefined> }
  | WakeUp
  | { readonly kind: 'wait' }

/** A buffered value that leaves when a custom scheduler selects it. */
export class ScheduledItem<T> implements Item<T> {
  /** What the scheduler sees, the same object each time. */
  readonly entry: ScheduledEntry<T>
  /** What the scheduler chose for the queue with this item, until the queue adds it. */
  choice: Choice<T> | undefined
  /** Undefined if the order is not fair. */
  readonly group: Group<undefined> | undefined
  /** How its group came to deliver it, by the latest choice that stood. */
  award: Award<undefined> | undefined
  /** Whether the queue owns the value. */
  held = false
  previous: Item<T> | undefined = undefined
  next: Item<T> | undefined = undefined

  constructor(entry: ScheduledEntry<T>, group: Group<undefined> | undefined) {
    this.entry = Object.freeze(entry)
    this.group = group
  }

  get value(): T {
    return this.entry.value
  }

  get weight(): number {
    return this.entry.weight
  }
}

export function isScheduled<T>(item: Item<T>): item is ScheduledItem<T> {
  return item instanceof ScheduledItem
}
