import { Queue } from '@resiliencejs/admission'
import type { WaitOptions } from '@resiliencejs/sync'
import type { Clock } from '@resiliencejs/time'

export interface Ticket {
  readonly id: string
  readonly severity: 'outage' | 'bug' | 'question'
}

export interface SupportDeskOptions {
  readonly maxTickets: number
  /** Receives each ticket that has to go elsewhere, because more pressing ones fill the desk. */
  readonly refer: (ticket: Ticket) => void | Promise<void>
  /** Measures how long tickets wait. Tests can control it. */
  readonly time?: Pick<Clock, 'monotonicNow'> | undefined
}

const priorities = { outage: 4, bug: 1, question: 0 }

/** Answers the most pressing tickets first, without making the others wait forever. */
export class SupportDesk {
  readonly #tickets: Queue<Ticket>

  constructor({ maxTickets, refer, time }: SupportDeskOptions) {
    this.#tickets = new Queue<Ticket>({
      capacity: { count: maxTickets },
      // After four hours, a question is as pressing as a new outage.
      order: { priority: ({ severity }) => priorities[severity], ageByOneEvery: '1h' },
      overflow: 'evict-lowest',
      onDiscard: refer,
      time,
    })
  }

  /** Returns false if the desk is full of tickets that are at least as pressing. This one is then referred. */
  open(ticket: Ticket): boolean {
    return this.#tickets.tryEnqueue(ticket).kind === 'accepted'
  }

  /** Answers tickets until the desk is closed and none are left. */
  async work(answer: (ticket: Ticket) => Promise<void>, options?: WaitOptions): Promise<void> {
    for await (const ticket of this.#tickets.items(options)) await answer(ticket)
  }

  close(): void {
    this.#tickets.close()
  }
}
