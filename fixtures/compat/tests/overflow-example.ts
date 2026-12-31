import { Queue, type OverflowAction, type QueueEntry } from '@resiliencejs/admission'

export interface Warmup {
  readonly key: string
  readonly cost: number
  readonly urgent: boolean
}

/** Plans which cache entries to load, up to a total cost. Urgent ones replace optional ones. */
export class CacheWarmer {
  readonly #plan: Queue<Warmup>

  /** `skip` receives each entry that was offered or planned but will not be loaded. */
  constructor(maxCost: number, skip: (warmup: Warmup) => void) {
    this.#plan = new Queue<Warmup>({
      capacity: { weight: maxCost },
      weight: ({ cost }) => cost,
      // The strategy never lets a producer wait.
      waiters: { producers: 0 },
      overflow({ incoming, buffered }): OverflowAction<Warmup> {
        if (!incoming.value.urgent) return { kind: 'discard' }
        const planned = buffered.reduce((total, { weight }) => total + weight, 0)
        let excess = planned + incoming.weight - maxCost
        const entries: QueueEntry<Warmup>[] = []
        for (const entry of buffered) {
          if (excess <= 0) break
          if (entry.value.urgent) continue
          entries.push(entry)
          excess -= entry.weight
        }
        return excess > 0 ? { kind: 'reject' } : { kind: 'evict', entries }
      },
      onDiscard: skip,
    })
  }

  /** Returns false if the plan is full of urgent work. The caller then decides what to do with the entry. */
  plan(warmup: Warmup): boolean {
    return this.#plan.tryEnqueue(warmup).kind !== 'full'
  }

  /** Accepts no more entries and loads the planned ones. */
  async load(warm: (key: string) => Promise<void>): Promise<void> {
    this.#plan.close()
    for await (const { key } of this.#plan) await warm(key)
  }
}
