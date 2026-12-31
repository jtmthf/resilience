import type { Duration, Timer, TimerHandle } from '@resiliencejs/time'
import type { Item } from './item.js'
import type { ScheduledEntry } from './schedule.js'

/** A valid decision to decide again after a delay. Owns the timer once one is needed. */
export class WakeUp {
  readonly kind = 'wake'
  readonly #delay: Duration
  #timer: TimerHandle | undefined

  constructor(delay: Duration) {
    this.#delay = delay
  }

  get started(): boolean {
    return this.#timer !== undefined
  }

  /** @throws whatever the time source throws. There is no timer then. */
  start(time: Timer, onWake: (wakeUp: WakeUp) => void): void {
    this.#timer ??= time.schedule(this.#delay, () => onWake(this))
  }

  cancel(): void {
    const timer = this.#timer
    this.#timer = undefined
    try {
      timer?.cancel()
    } catch {
      // The change that made the timer needless took effect. The timer has none if it still fires.
    }
  }
}

/** A valid decision, with the item in place of its entry. */
export type Choice<T> =
  | { readonly kind: 'select'; readonly item: ScheduledItem<T> }
  | WakeUp
  | { readonly kind: 'wait' }

/** A buffered value that leaves when a custom scheduler selects it. */
export class ScheduledItem<T> implements Item<T> {
  /** What the scheduler sees, the same object each time. */
  readonly entry: ScheduledEntry<T>
  /** What the scheduler chose for the queue with this item, until the queue adds it. */
  choice: Choice<T> | undefined
  /** Whether the queue owns the value. */
  held = false
  previous: Item<T> | undefined = undefined
  next: Item<T> | undefined = undefined

  constructor(entry: ScheduledEntry<T>) {
    this.entry = Object.freeze(entry)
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
