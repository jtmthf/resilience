import { createSeededRandom } from '@resiliencejs/schedule/testing'
import type { RandomSource } from '@resiliencejs/schedule'
import { CountdownLatch } from '@resiliencejs/sync'
import { describeValue } from '../describe.ts'
import type { Workload, WorkloadReport } from '../harness.ts'
import { createScopeSource, createSignalSource, type InterruptionSource } from '../interruption.ts'
import { createRetentionProbe, type RetentionProbe } from '../retention.ts'
import { nextTurn, randomInteger } from '../semaphore.ts'
import type { FailureTrace } from '../trace.ts'
import { verifyRetained } from '../verify.ts'

const REPORTS = 32
const WAITS_PER_LATCH = 1_000
/** How many waits stay pending while others come and go. */
const MAX_PENDING = 256

export interface LatchWorkloadOptions {
  /** How many waits to start. */
  readonly size: number
  /** Replaces the latch, so that a test can break it. */
  readonly create?: (count: number) => CountdownLatch
}

interface PendingWait {
  readonly id: number
  readonly source: InterruptionSource
  expected: 'pending' | 'opened' | 'interrupted'
}

/** Starts and interrupts waits on one latch between its reports. */
class LatchRun {
  readonly #latch: CountdownLatch
  readonly #random: RandomSource
  readonly #trace: FailureTrace
  readonly #probe: RetentionProbe
  readonly #pending: PendingWait[] = []
  #remaining = REPORTS
  /** Waits that should have ended, and those that did. */
  #expectedEnded = 0
  #ended = 0
  #lastOpened = -1
  /** Found in a callback, where throwing would not reach the workload. */
  #failure: Error | undefined

  constructor({
    latch,
    random,
    trace,
    probe,
  }: {
    readonly latch: CountdownLatch
    readonly random: RandomSource
    readonly trace: FailureTrace
    readonly probe: RetentionProbe
  }) {
    this.#latch = latch
    this.#random = random
    this.#trace = trace
    this.#probe = probe
  }

  /** Starts a wait, then may interrupt one or report, but never opens the latch. */
  async step(id: number): Promise<void> {
    this.#wait(id)
    if (this.#pending.length > MAX_PENDING) this.#interruptAny()
    if (this.#remaining > 1 && this.#random.next() < REPORTS / WAITS_PER_LATCH) this.#report()
    await this.#check()
  }

  async interruptAll(): Promise<void> {
    while (this.#pending.length > 0) this.#interruptAny()
    await this.#check()
  }

  /** Makes the remaining reports, which must wake every pending wait in arrival order. */
  async open(): Promise<void> {
    while (this.#remaining > 1) this.#report()
    await this.#check()
    const woken = this.#pending.splice(0)
    for (const wait of woken) wait.expected = 'opened'
    this.#expectedEnded += woken.length
    this.#report()
    // The latch has opened, so neither an interruption nor another report can change anything.
    for (const { source } of woken) source.interrupt(-1)
    if (this.#latch.countDown()) throw new Error('An open latch accepted a report')
    await this.#check()
    for (const { source } of woken) source.dispose()
    await this.#latch.wait()
  }

  #wait(id: number): void {
    const source = this.#random.next() < 0.5 ? createSignalSource() : createScopeSource()
    const entry: PendingWait = { id, source, expected: 'pending' }
    this.#trace.record('wait', { waiter: id, source: source.kind })
    this.#pending.push(entry)
    const wait = this.#latch.wait(source.waitOptions)
    this.#probe.track(wait)
    wait.then(
      () => {
        this.#end(entry, 'opened')
        if (id < this.#lastOpened) this.#fail(`Waiter ${id} woke after waiter ${this.#lastOpened}`)
        this.#lastOpened = id
      },
      (reason: unknown) => this.#end(entry, reason === id ? 'interrupted' : describeValue(reason)),
    )
  }

  #interruptAny(): void {
    const index = randomInteger(this.#random, { min: 0, max: this.#pending.length - 1 })
    for (const wait of this.#pending.splice(index, 1)) {
      this.#trace.record('interrupt', { waiter: wait.id, source: wait.source.kind })
      wait.expected = 'interrupted'
      this.#expectedEnded += 1
      wait.source.interrupt(wait.id)
      wait.source.dispose()
    }
  }

  #report(): void {
    this.#remaining -= 1
    this.#trace.record('countDown', { remaining: this.#remaining })
    if (!this.#latch.countDown()) throw new Error('A counting latch refused a report')
  }

  #end({ id, expected }: PendingWait, outcome: string): void {
    this.#ended += 1
    if (outcome !== expected) this.#fail(`Expected waiter ${id} ${expected}, received ${outcome}`)
  }

  #fail(message: string): void {
    this.#failure ??= new Error(message)
  }

  async #check(): Promise<void> {
    // The outcome of a wait reaches its callback in the next microtask.
    await Promise.resolve()
    if (this.#failure !== undefined) throw this.#failure
    if (this.#ended !== this.#expectedEnded) {
      throw new Error(`Expected ${this.#expectedEnded} ended waits, received ${this.#ended}`)
    }
    const { remaining } = this.#latch
    if (remaining !== this.#remaining) {
      throw new Error(`Expected remaining=${this.#remaining}, received remaining=${remaining}`)
    }
  }
}

export function latchWaiters({
  size,
  create = (count): CountdownLatch => new CountdownLatch(count),
}: LatchWorkloadOptions): Workload {
  return {
    name: 'latch-waiters',
    description: 'Start and interrupt waits on latches while independent reports open them',
    minimum: size,
    seed: 170n,
    async run({ seed, trace }): Promise<WorkloadReport> {
      const random = createSeededRandom(seed)
      const probe = createRetentionProbe()
      // Opened latches stay reachable, so that a wait they keep counts as retained.
      const latches: CountdownLatch[] = []
      const start = (): LatchRun => {
        const latch = create(REPORTS)
        latches.push(latch)
        trace.record('latch', { latch: latches.length, reports: REPORTS })
        return new LatchRun({ latch, random, trace, probe })
      }

      let run = start()
      for (let id = 0; id < size; id += 1) {
        if (id > 0 && id % WAITS_PER_LATCH === 0) {
          await run.open()
          await nextTurn()
          run = start()
        }
        await run.step(id)
      }
      // Opening the last latch first would hide interrupted waits that it still keeps.
      await run.interruptAll()
      trace.record('quiescent', { waits: size, latches: latches.length })
      const retained = await verifyRetained({ probe, trace })
      await run.open()
      const unopened = latches.filter(({ remaining }) => remaining !== 0).length
      if (unopened > 0) throw new Error(`${unopened} latches never opened`)
      return { operations: size, retained }
    },
  }
}
