import type { Award, Group } from './fairness.js'
import type { Expiry, Item } from './item.js'
import type { ScheduledEntry } from './schedule.js'
import type { WakeUp } from './wake-up.js'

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
  expiry: Expiry<T> | undefined = undefined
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
