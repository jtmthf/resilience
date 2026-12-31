import { MonotonicInstant, type Clock, type Timer, type TimerHandle } from '@resiliencejs/time'
import { systemTimeSource } from '@resiliencejs/time/system'
import { ScheduledItem, type Choice } from './scheduled-item.js'
import type { QueueSchedule, QueueScheduler, ScheduleDecision } from './schedule.js'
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

/** @throws {TypeError | RangeError} if the decision is invalid. */
function choiceOf<T>(
  decision: ScheduleDecision<T>,
  { items, now }: { readonly items: readonly ScheduledItem<T>[]; readonly now: MonotonicInstant },
): Choice<T> {
  switch (decision.kind) {
    case 'wait':
      return WAIT
    case 'wake': {
      const { at } = decision
      if (MonotonicInstant.compare(at, now) > 0) return { kind: 'wake', delay: at.since(now) }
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

/**
 * Asks a custom scheduler which value leaves next. While consumers wait, its latest
 * choice holds until the queue changes or the wake-up that it asked for.
 */
export class Scheduler<T> {
  readonly #schedule: QueueScheduler<T>
  readonly #parts: SchedulerParts
  readonly #time: Pick<Clock, 'monotonicNow'> & Timer
  #choice: Choice<T> | undefined
  /** The timer of the current choice. */
  #wakeUp: TimerHandle | undefined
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
   * @throws whatever the scheduler throws, or an error if its decision is invalid. Nothing changed then.
   */
  anticipate(items: readonly ScheduledItem<T>[]): void {
    const incoming = items.at(-1)
    if (incoming !== undefined) incoming.choice = this.#choose(items, incoming.entry.enqueuedAt)
  }

  /** Adopts what was anticipated for the item that the queue just added. */
  added(item: ScheduledItem<T>): void {
    this.forget()
    this.#choice = item.choice
    item.choice = undefined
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
  prepare(items: () => readonly ScheduledItem<T>[]): boolean {
    this.#choice ??= this.#choose(items())
    if (this.#choice.kind === 'wake') this.#wakeUp ??= this.#startTimer(this.#choice)
    return this.#choice.kind === 'select'
  }

  /** Drops the choice, because the queue changed or nobody waits for it anymore. */
  forget(): void {
    const wakeUp = this.#wakeUp
    this.#choice = undefined
    this.#wakeUp = undefined
    wakeUp?.cancel()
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
      const view: QueueSchedule<T> = {
        eligible: items.map(({ entry }) => entry),
        now,
        closed: isClosed(),
      }
      // Reading the decision can run application code too.
      return choiceOf(schedule(view), { items, now })
    } finally {
      standstill.end(wasRunning)
    }
  }

  #startTimer(choice: Choice<T> & { readonly kind: 'wake' }): TimerHandle {
    const { onWake, standstill } = this.#parts
    const wasRunning = standstill.begin('scheduler')
    try {
      return this.#time.schedule(choice.delay, () => {
        // A time source can fail to cancel a timer.
        if (this.#choice !== choice) return
        this.forget()
        onWake()
      })
    } finally {
      standstill.end(wasRunning)
    }
  }
}
