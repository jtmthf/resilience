import { Queue, type QueueOptions } from '@resiliencejs/admission'
import type { RandomSource } from '@resiliencejs/schedule'
import type { RetentionProbe } from './retention.ts'
import type { FailureTrace } from './trace.ts'

export interface QueueWorkloadOptions {
  /** The operations to run, which is also the least that the workload accepts. */
  readonly size: number
  /** Lets a test supply a queue with a known defect. */
  readonly create?: <T>(options: QueueOptions<T>) => Queue<T>
}

export function createQueue<T>(options: QueueOptions<T>): Queue<T> {
  return new Queue<T>(options)
}

/** What the parts of one run share. `reached` counts the situations that the run has to cover. */
export interface QueueRun<Situation extends string> {
  readonly create: NonNullable<QueueWorkloadOptions['create']>
  readonly random: RandomSource
  readonly trace: FailureTrace
  readonly probe: RetentionProbe
  readonly reached: Record<Situation, number>
}

type Observed = Pick<Queue<unknown>, 'snapshot'>

/** What became of a value. `returned` means that its producer still owns it. */
export type Owner = 'consumer' | 'returned' | 'discarded'

/**
 * Checks that each value ends up in one place, whoever reports it. Most reports come from handlers
 * and listeners, whose errors the queue would hide, so {@link verify} throws what they found.
 */
export class Ledger {
  readonly #owners: (Owner | undefined)[] = []
  readonly #counts: Record<Owner, number> = { consumer: 0, returned: 0, discarded: 0 }
  #failure: Error | undefined

  /** Numbers the next value that a producer offers. */
  offer(): number {
    return this.#owners.push(undefined) - 1
  }

  settle(value: number, owner: Owner): void {
    const previous = this.#owners[value]
    if (previous !== undefined) {
      this.#failure ??= new Error(`Value ${value} went to ${owner} after it went to ${previous}`)
    }
    this.#owners[value] = owner
    this.#counts[owner] += 1
  }

  count(owner: Owner): number {
    return this.#counts[owner]
  }

  /**
   * Call it once everything has settled.
   *
   * @throws {Error} if a value had two owners, or if the queue and its waiting producers do not
   * hold exactly the values that nobody has reported.
   */
  verify(queue: Observed): void {
    if (this.#failure !== undefined) throw this.#failure
    const { consumer, returned, discarded } = this.#counts
    const { buffered, waitingProducers } = queue.snapshot()
    const open = this.#owners.length - consumer - returned - discarded
    if (buffered + waitingProducers !== open) {
      throw new Error(
        `Expected ${open} values without an owner, received buffered=${buffered} waitingProducers=${waitingProducers}`,
      )
    }
  }
}

/** @throws {Error} if anyone still waits on the queue. */
export function verifyNobodyWaits(queue: Observed): void {
  const { waitingProducers, waitingConsumers, waitingForReadiness } = queue.snapshot()
  if (waitingProducers + waitingConsumers + waitingForReadiness > 0) {
    throw new Error(
      `Expected no waits, received producers=${waitingProducers} consumers=${waitingConsumers} readiness=${waitingForReadiness}`,
    )
  }
}
