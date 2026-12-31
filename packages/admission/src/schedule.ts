import type { MonotonicInstant } from '@resiliencejs/time'

/** A value that the queue owns, as a scheduler sees it. Immutable. */
export interface ScheduledEntry<T> {
  readonly value: T
  readonly weight: number
  /** When the queue accepted the value. */
  readonly enqueuedAt: MonotonicInstant
}

/** What a scheduler decides about, at one instant. */
export interface SchedulerView<T> {
  /**
   * The values that can leave, in the order they arrived. There is at least one. With
   * `order.fairBy`, only those of one group.
   */
  readonly eligible: readonly ScheduledEntry<T>[]
  /** The only time to go by. Reading a clock again could give another. */
  readonly now: MonotonicInstant
  /** Whether the queue refuses new values, so that nothing else will arrive. */
  readonly closed: boolean
}

/** With `order.fairBy`, a decision to deliver nothing holds back one group. Others can still deliver. */
export type ScheduleDecision<T> =
  /** Deliver the value of this entry of `eligible`. */
  | { readonly kind: 'select'; readonly entry: ScheduledEntry<T> }
  /** Deliver nothing and decide again at this instant, or sooner if the queue changes. It has to be later than `now`. */
  | { readonly kind: 'wake'; readonly at: MonotonicInstant }
  /** Deliver nothing until a value arrives or leaves or the queue closes. */
  | { readonly kind: 'wait' }

/** Decides which value a consumer receives next, if any. See `order.schedule`. */
export type QueueScheduler<T> = (schedule: SchedulerView<T>) => ScheduleDecision<T>
