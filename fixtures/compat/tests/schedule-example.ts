import { Queue, type SchedulerView, type ScheduleDecision } from '@resiliencejs/admission'
import type { WaitOptions } from '@resiliencejs/sync'
import { MonotonicInstant, type Clock, type Duration, type Timer } from '@resiliencejs/time'

export interface Reminder {
  readonly text: string
  /** How long after it was added the reminder is due. */
  readonly delay: Duration
}

/** Picks the reminder that is due first, or sleeps until then. */
function earliest({ eligible, now }: SchedulerView<Reminder>): ScheduleDecision<Reminder> {
  const due = eligible.map((entry) => ({ entry, at: entry.enqueuedAt.add(entry.value.delay) }))
  const [first] = due.toSorted((left, right) => MonotonicInstant.compare(left.at, right.at))
  if (first === undefined) return { kind: 'wait' }
  const { entry, at } = first
  return MonotonicInstant.compare(at, now) > 0 ? { kind: 'wake', at } : { kind: 'select', entry }
}

/** Delivers each reminder once it is due. */
export class Reminders {
  readonly #reminders: Queue<Reminder>

  /** Tests can control the time. */
  constructor(time?: Pick<Clock, 'monotonicNow'> & Timer) {
    this.#reminders = new Queue<Reminder>({ order: { schedule: earliest }, time })
  }

  add(reminder: Reminder): void {
    this.#reminders.tryEnqueue(reminder)
  }

  /** Delivers reminders until none are left after {@link close}. */
  async deliver(notify: (text: string) => Promise<void>, options?: WaitOptions): Promise<void> {
    for await (const { text } of this.#reminders.items(options)) await notify(text)
  }

  /** Accepts no more reminders. Those that are left are still delivered when they are due. */
  close(): void {
    this.#reminders.close()
  }
}
