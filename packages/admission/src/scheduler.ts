import type { WaitOptions } from '@resiliencejs/sync'
import { interruptionOf } from '@resiliencejs/sync/internal'
import { Duration, MonotonicInstant } from '@resiliencejs/time'
import { Fairness, type Group } from './fairness.js'
import { isFair, type QueueOrder } from './order.js'
import { timerFor, type SuppliedTime, type SuppliedTimer } from './supplied-time.js'
import { ScheduledItem, type Choice } from './scheduled-item.js'
import type { QueueScheduler } from './schedule.js'
import type { Standstill } from './standstill.js'
import { WakeUp } from './wake-up.js'

const WAIT = { kind: 'wait' } as const

interface SchedulerParts {
  readonly standstill: Standstill
  /** The host's time by default. */
  readonly time: SuppliedTime | undefined
  /** Whoever waits for a value. Decisions are kept only for them. */
  readonly consumers: { readonly first: unknown }
  readonly isClosed: () => boolean
  /** Runs once it is time to decide again. */
  readonly onWake: () => void
}

const earlier = (wakeUp: WakeUp, other: WakeUp | undefined): WakeUp =>
  other === undefined || Duration.compare(wakeUp.delay, other.delay) < 0 ? wakeUp : other

const isLiveAt = <T>({ expiry }: ScheduledItem<T>, now: MonotonicInstant): boolean =>
  expiry === undefined || MonotonicInstant.compare(expiry.at, now) > 0

/** The items that have not expired, even if the queue has yet to take the others out. */
function liveAt<T>(
  items: readonly ScheduledItem<T>[],
  now: MonotonicInstant,
): readonly ScheduledItem<T>[] {
  // Most decisions find none that has expired, and then create nothing.
  for (const item of items) {
    if (!isLiveAt(item, now)) return items.filter((each) => isLiveAt(each, now))
  }
  return items
}

/**
 * Asks a custom scheduler which value leaves next. While consumers wait, its latest
 * choice holds until the queue changes or the wake-up that it asked for.
 */
export class Scheduler<T> {
  readonly #schedule: QueueScheduler<T>
  readonly #parts: SchedulerParts
  /** Set if groups take turns. The scheduler then chooses among the values of one. */
  readonly #fairness: Fairness<T, undefined> | undefined
  readonly #time: SuppliedTimer
  #choice: Choice<T> | undefined
  #failure: { readonly reason: unknown } | undefined

  /** @throws {TypeError} if the time source cannot start timers. */
  constructor(
    order: QueueOrder<T> & { readonly schedule: QueueScheduler<T> },
    parts: SchedulerParts,
  ) {
    this.#schedule = order.schedule
    this.#fairness = isFair(order) ? new Fairness(order, () => undefined) : undefined
    this.#parts = parts
    this.#time = timerFor('order.schedule', parts.time)
  }

  /** Why the scheduler decides nothing anymore. */
  get failure(): { readonly reason: unknown } | undefined {
    return this.#failure
  }

  /** The number of groups that have values. */
  get groups(): number {
    return this.#fairness?.size ?? 0
  }

  /** The item to deliver, if the current choice is to deliver one. */
  get selected(): ScheduledItem<T> | undefined {
    return this.#choice?.kind === 'select' ? this.#choice.item : undefined
  }

  /** Whether an arriving value needs a choice, because someone waits for one. */
  get awaited(): boolean {
    return this.#parts.consumers.first !== undefined
  }

  /** @throws whatever the clock or the functions of a fair order throw, or an error if the share is invalid. */
  receive(value: T, weight: number): ScheduledItem<T> {
    const { standstill } = this.#parts
    const wasRunning = standstill.begin('scheduler')
    try {
      const enqueuedAt = this.#time.monotonicNow()
      return new ScheduledItem({ value, weight, enqueuedAt }, this.#fairness?.join(value))
    } finally {
      standstill.end(wasRunning)
    }
  }

  /**
   * Chooses for the items that the queue will hold once the last one is added.
   *
   * @throws whatever the time source or scheduler throws, or an error if its decision is invalid.
   * Nothing changed then.
   */
  anticipate(items: ScheduledItem<T>[], incoming: ScheduledItem<T>): void {
    items.push(incoming)
    try {
      const choice = this.#choose(items, incoming.entry.enqueuedAt)
      if (!this.awaited) return
      if (choice.kind === 'wake') this.#start(choice)
      incoming.choice = choice
    } catch (error) {
      this.withdrawn(incoming)
      throw error
    }
  }

  /** Adopts what was anticipated for the item that the queue just added. */
  added(item: ScheduledItem<T>): void {
    this.forget()
    const choice = item.choice
    // An interruption check or the previous timer's cancellation can move the clock.
    if (choice !== undefined && (choice.kind !== 'wake' || !choice.fired)) this.#adopt(choice)
    item.choice = undefined
  }

  /** Drops an item that the queue does not add or that leaves it, with what was anticipated for it. */
  withdrawn(item: ScheduledItem<T>): void {
    if (item.choice?.kind === 'wake') this.#cancel(item.choice)
    item.choice = undefined
    if (item.group !== undefined) this.#fairness?.leave(item.group)
  }

  /** Charges the group of an item that is about to be delivered, if groups take turns. */
  charge({ award, weight }: ScheduledItem<T>): void {
    if (award !== undefined) this.#fairness?.charge(award, weight)
  }

  /** Whether an item that was chosen can still be delivered after application code ran. */
  stands({ award, held }: ScheduledItem<T>): boolean {
    return held && (award === undefined || this.#fairness?.isCurrent(award) !== false)
  }

  /** Rechecks the caller before the anticipated buffer change can commit. */
  checkInterruption(item: ScheduledItem<T>, options: WaitOptions | undefined): void {
    if (options === undefined) return
    const { standstill } = this.#parts
    const previous = standstill.begin('scheduler')
    try {
      const interruption = interruptionOf(options)
      if (interruption !== undefined) throw interruption.reason
    } catch (error) {
      this.withdrawn(item)
      throw error
    } finally {
      standstill.end(previous)
    }
  }

  /**
   * Chooses afresh for a caller that nobody is ahead of.
   *
   * @throws whatever the clock or scheduler throws, or an error if its decision is invalid.
   */
  select(items: readonly ScheduledItem<T>[]): ScheduledItem<T> | undefined {
    this.forget()
    this.#adopt(this.#choose(items))
    return this.selected
  }

  /**
   * Makes sure that there is a choice, and a timer if it needs one. Returns whether it is to deliver an item.
   *
   * @throws whatever the time source or scheduler throws, or an error if its decision is invalid.
   */
  prepare(items: () => readonly ScheduledItem<T>[], joining: boolean): boolean {
    const choice = this.#choice ?? this.#adopt(this.#choose(items()))
    if (!joining && !this.awaited) {
      this.forget()
      return false
    }
    if (choice.kind !== 'wake') return choice.kind === 'select'
    this.#start(choice)
    // Starting the timer can have interrupted the last consumer.
    if (this.#choice !== choice) this.#cancel(choice)
    return false
  }

  /** Drops the choice, because the queue changed. */
  forget(): void {
    const choice = this.#choice
    this.#choice = undefined
    if (choice?.kind === 'wake') this.#cancel(choice)
  }

  fail(reason: unknown): void {
    this.#failure = { reason }
    this.forget()
  }

  /** Lets a choice stand until the queue changes. */
  #adopt(choice: Choice<T>): Choice<T> {
    this.#choice = choice
    if (choice.kind === 'select') choice.item.award = choice.award
    return choice
  }

  #choose(items: readonly ScheduledItem<T>[], instant?: MonotonicInstant): Choice<T> {
    if (this.#failure !== undefined) throw this.#failure.reason
    const { standstill } = this.#parts
    const wasRunning = standstill.begin('scheduler')
    try {
      const now = instant ?? this.#time.monotonicNow()
      const live = liveAt(items, now)
      return live.length === 0 ? WAIT : this.#askNext(live, now)
    } finally {
      standstill.end(wasRunning)
    }
  }

  /** Asks the scheduler, about each group in turn if there are any, until it is clear which one is next. */
  #askNext(items: readonly ScheduledItem<T>[], now: MonotonicInstant): Choice<T> {
    const fairness = this.#fairness
    if (fairness === undefined) return this.#ask(items, now)
    const itemsOf = Map.groupBy(items, ({ group }) => group)
    const selected = new Map<Group<undefined>, ScheduledItem<T>>()
    let earliest: WakeUp | undefined
    const award = fairness.award((group) => {
      // A group has none if all of them are about to be evicted.
      const own = itemsOf.get(group)
      if (own === undefined) return undefined
      const choice = this.#ask(own, now)
      if (choice.kind === 'select') {
        selected.set(group, choice.item)
        return choice.item.weight
      }
      if (choice.kind === 'wake') earliest = earlier(choice, earliest)
      return undefined
    })
    const item = award && selected.get(award.group)
    if (award === undefined || item === undefined) return earliest ?? WAIT
    // Only turns that begin depend on who could have had one.
    if (award.turns === 0) return { kind: 'select', item, award }
    const candidates = new Set(selected.keys())
    return { kind: 'select', item, award: { ...award, candidates } }
  }

  /** @throws whatever the scheduler throws, or an error if its decision is invalid. */
  #ask(items: readonly ScheduledItem<T>[], now: MonotonicInstant): Choice<T> {
    const schedule = this.#schedule
    const eligible = items.map(({ entry }) => entry)
    // Reading the decision can run application code too.
    const decision = schedule({ eligible, now, closed: this.#parts.isClosed() })
    switch (decision.kind) {
      case 'wait':
        return WAIT
      case 'wake': {
        const { at } = decision
        if (MonotonicInstant.compare(at, now) > 0) return new WakeUp(at.since(now))
        throw new RangeError('Expected order.schedule to wake at a later instant')
      }
      case 'select': {
        const { entry } = decision
        const item = items.find((each) => each.entry === entry)
        if (item !== undefined) return { kind: 'select', item }
        throw new TypeError('Expected order.schedule to select an eligible entry')
      }
      default:
        throw new TypeError('Expected order.schedule to return a decision')
    }
  }

  #start(wakeUp: WakeUp): void {
    if (wakeUp.started) return
    const { standstill } = this.#parts
    const wasRunning = standstill.begin('scheduler')
    try {
      wakeUp.start(this.#time, this.#onWake)
    } finally {
      standstill.end(wasRunning)
    }
  }

  #cancel(wakeUp: WakeUp): void {
    if (!wakeUp.started) return
    const { standstill } = this.#parts
    const previous = standstill.begin('scheduler')
    try {
      wakeUp.cancel()
    } finally {
      standstill.end(previous)
    }
  }

  readonly #onWake = (wakeUp: WakeUp): void => {
    // A time source can fail to cancel a timer.
    if (this.#choice !== wakeUp) return
    this.forget()
    this.#parts.onWake()
  }
}
