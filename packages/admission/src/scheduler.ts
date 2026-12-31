import type { WaitOptions } from '@resiliencejs/sync'
import { interruptionOf } from '@resiliencejs/sync/internal'
import { MonotonicInstant, type Clock, type Timer } from '@resiliencejs/time'
import { systemTimeSource } from '@resiliencejs/time/system'
import { ScheduledItem, WakeUp, type Choice } from './scheduled-item.js'
import type { QueueScheduler } from './schedule.js'
import type { Standstill } from './standstill.js'

const WAIT = { kind: 'wait' } as const

type SchedulerClock = Pick<Clock, 'monotonicNow'> & Partial<Timer>

interface SchedulerParts {
  readonly standstill: Standstill
  /** The host's time by default. */
  readonly time: SchedulerClock | undefined
  /** Whoever waits for a value. Decisions are kept only for them. */
  readonly consumers: { readonly first: unknown }
  readonly isClosed: () => boolean
  /** Runs once it is time to decide again. */
  readonly onWake: () => void
}

const canSchedule = (time: SchedulerClock): time is Pick<Clock, 'monotonicNow'> & Timer =>
  typeof time.schedule === 'function'

/**
 * Asks a custom scheduler which value leaves next. While consumers wait, its latest
 * choice holds until the queue changes or the wake-up that it asked for.
 */
export class Scheduler<T> {
  readonly #schedule: QueueScheduler<T>
  readonly #parts: SchedulerParts
  readonly #time: Pick<Clock, 'monotonicNow'> & Timer
  #choice: Choice<T> | undefined
  #failure: { readonly reason: unknown } | undefined

  /** @throws {TypeError} if the time source cannot start timers. */
  constructor(schedule: QueueScheduler<T>, parts: SchedulerParts) {
    this.#schedule = schedule
    this.#parts = parts
    const time = parts.time ?? systemTimeSource
    if (!canSchedule(time)) {
      throw new TypeError('order.schedule requires a time source that can start timers')
    }
    this.#time = time
  }

  /** Why the scheduler decides nothing anymore. */
  get failure(): { readonly reason: unknown } | undefined {
    return this.#failure
  }

  /** The item to deliver, if the current choice is to deliver one. */
  get selected(): ScheduledItem<T> | undefined {
    return this.#choice?.kind === 'select' ? this.#choice.item : undefined
  }

  /** Whether an arriving value needs a choice, because someone waits for one. */
  get awaited(): boolean {
    return this.#parts.consumers.first !== undefined
  }

  /** @throws whatever the clock throws. */
  receive(value: T, weight: number): ScheduledItem<T> {
    const { standstill } = this.#parts
    const wasRunning = standstill.begin('scheduler')
    try {
      return new ScheduledItem({ value, weight, enqueuedAt: this.#time.monotonicNow() })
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
    const choice = this.#choose(items, incoming.entry.enqueuedAt)
    if (!this.awaited) return
    if (choice.kind === 'wake') this.#start(choice)
    incoming.choice = choice
  }

  /** Adopts what was anticipated for the item that the queue just added. */
  added(item: ScheduledItem<T>): void {
    this.forget()
    const choice = item.choice
    // An interruption check or the previous timer's cancellation can move the clock.
    if (choice?.kind !== 'wake' || !choice.fired) this.#choice = choice
    item.choice = undefined
  }

  /** Drops what was anticipated for an item that the queue does not add. */
  withdrawn(item: ScheduledItem<T>): void {
    if (item.choice?.kind === 'wake') this.#cancel(item.choice)
    item.choice = undefined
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
    this.#choice = this.#choose(items)
    return this.selected
  }

  /**
   * Makes sure that there is a choice, and a timer if it needs one. Returns whether it is to deliver an item.
   *
   * @throws whatever the time source or scheduler throws, or an error if its decision is invalid.
   */
  prepare(items: () => readonly ScheduledItem<T>[], joining: boolean): boolean {
    const choice = (this.#choice ??= this.#choose(items()))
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

  #choose(items: readonly ScheduledItem<T>[], instant?: MonotonicInstant): Choice<T> {
    if (this.#failure !== undefined) throw this.#failure.reason
    const { isClosed, standstill } = this.#parts
    const schedule = this.#schedule
    const wasRunning = standstill.begin('scheduler')
    try {
      const now = instant ?? this.#time.monotonicNow()
      const eligible = items.map(({ entry }) => entry)
      // Reading the decision can run application code too.
      const decision = schedule({ eligible, now, closed: isClosed() })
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
    } finally {
      standstill.end(wasRunning)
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
