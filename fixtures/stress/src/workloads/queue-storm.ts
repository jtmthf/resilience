import type { Queue } from '@resiliencejs/admission'
import { createCancellationScope, DeadlineExceededError } from '@resiliencejs/cancellation'
import { createSeededRandom } from '@resiliencejs/schedule/testing'
import { ClosedError } from '@resiliencejs/sync'
import { Deadline, Duration, type MonotonicInstant, type TimerHandle } from '@resiliencejs/time'
import { createVirtualClock } from '@resiliencejs/time/testing'
import { describeValue } from '../describe.ts'
import type { Workload, WorkloadReport } from '../harness.ts'
import { createRandomSource, type InterruptionSource } from '../interruption.ts'
import {
  createQueue,
  Ledger,
  verifyNobodyWaits,
  type QueueRun,
  type QueueWorkloadOptions,
} from '../queues.ts'
import { createRetentionProbe } from '../retention.ts'
import { nextTurn } from '../semaphore.ts'
import { shuffledIndexes } from '../shuffle.ts'
import { verifyCoverage, verifyRetained } from '../verify.ts'

const CROWD = 500
/** Retention is measured after this many rounds, because each measurement looks at every value so far. */
const ROUNDS_PER_PROBE = 20

/** A scope whose deadline passes without its timer, so that only a look at the clock reveals it. */
function createLateSource(): InterruptionSource {
  const clock = createVirtualClock()
  const time = {
    monotonicNow: (): MonotonicInstant => clock.monotonicNow(),
    schedule: (): TimerHandle => ({ cancel(): void {} }),
  }
  const scope = createCancellationScope({
    deadline: Deadline.after(Duration.seconds(1), time),
    time,
  })
  let elapsed = false
  return {
    kind: 'late deadline',
    waitOptions: { scope },
    interrupt(): void {
      elapsed = true
      clock.advanceBy(Duration.seconds(1))
    },
    applied: () => elapsed,
    dispose: () => scope.dispose(),
  }
}

interface Value {
  readonly id: number
}

interface Call {
  readonly source: InterruptionSource
  settled: boolean
  /** Set if the call was still waiting when its source was interrupted. */
  doomed: boolean
}

type Situation =
  | 'delivered'
  | 'returned'
  | 'discarded'
  | 'doomed'
  | 'overdue'
  | 'reentrant'
  | 'endedByListener'
  | 'retained'

const reached = (): Record<Situation, number> => ({
  delivered: 0,
  returned: 0,
  discarded: 0,
  doomed: 0,
  overdue: 0,
  reentrant: 0,
  endedByListener: 0,
  retained: 0,
})

/** One crowd of callers on a queue, half of whom are interrupted while the others meet. */
class Round {
  readonly calls: Call[] = []
  readonly queue: Queue<Value>
  readonly #run: QueueRun<Situation>
  readonly #ledger = new Ledger()
  readonly #settled: Promise<void>[] = []
  /** What each call that took a value received, in the order of the calls. */
  readonly #received: (number | undefined)[] = []
  #failure: Error | undefined

  constructor(run: QueueRun<Situation>, capacity: number) {
    this.#run = run
    this.queue = run.create<Value>({
      capacity: { count: capacity },
      waiters: { producers: 2 * CROWD },
      onDiscard: ({ id }) => this.#ledger.settle(id, 'discarded'),
    })
  }

  #fail(message: string): void {
    this.#failure ??= new Error(message)
  }

  #offer(): Value {
    const value = { id: this.#ledger.offer() }
    this.#run.probe.track(value)
    return value
  }

  #receive(call: number, { id }: Value): void {
    this.#received[call] = id
    this.#ledger.settle(id, 'consumer')
  }

  tryEnqueue(): void {
    const value = this.#offer()
    try {
      if (this.queue.tryEnqueue(value).kind === 'full') this.#ledger.settle(value.id, 'returned')
    } catch (error) {
      if (!ClosedError.is(error)) throw error
      this.#ledger.settle(value.id, 'returned')
    }
  }

  tryDequeue(): boolean {
    const call = this.#received.push(undefined) - 1
    const result = this.queue.tryDequeue()
    if (result.kind === 'item') this.#receive(call, result.value)
    return result.kind === 'item'
  }

  end(): void {
    if (this.#run.random.next() < 0.5) this.queue.close()
    else this.queue.dispose()
  }

  start(side: 'enqueue' | 'dequeue'): void {
    const source =
      this.#run.random.next() < 0.3 ? createLateSource() : createRandomSource(this.#run.random)
    const call: Call = { source, settled: false, doomed: false }
    const index = this.calls.push(call) - 1
    this.#listen(source)
    this.#run.trace.record(side, { call: index, source: source.kind })
    const wait = side === 'enqueue' ? this.#enqueue(call) : this.#dequeue(call)
    this.#run.probe.track(wait)
    this.#settled.push(
      wait.then(
        () => {
          call.settled = true
          if (call.doomed) this.#fail(`Call ${index} succeeded after its interruption`)
        },
        (reason: unknown) => this.#rejected(index, reason),
      ),
    )
  }

  /** Lets some interruptions use the queue from an abort listener. */
  #listen({ waitOptions: { signal, scope } }: InterruptionSource): void {
    const choice = this.#run.random.next()
    if (choice > 0.25) return
    const listener = (): void => {
      this.#run.reached.reentrant += 1
      if (choice < 0.000_2 && !this.queue.closed) {
        this.#run.reached.endedByListener += 1
        this.end()
      } else if (choice < 0.125) this.tryEnqueue()
      else this.tryDequeue()
    }
    const target = signal ?? scope?.signal
    target?.addEventListener('abort', listener, { once: true })
  }

  async #enqueue({ source }: Call): Promise<void> {
    const value = this.#offer()
    try {
      await this.queue.enqueue(value, source.waitOptions)
    } catch (error) {
      this.#ledger.settle(value.id, 'returned')
      throw error
    }
  }

  async #dequeue({ source }: Call): Promise<void> {
    const call = this.#received.push(undefined) - 1
    const { value } = await this.queue.dequeue(source.waitOptions)
    this.#receive(call, value)
  }

  #rejected(index: number, reason: unknown): void {
    const call = this.calls[index]
    if (call === undefined) return
    call.settled = true
    const isOwn = reason === index || DeadlineExceededError.is(reason)
    if (isOwn && call.source.applied()) {
      if (call.source.kind === 'late deadline') this.#run.reached.overdue += 1
    } else if (!ClosedError.is(reason) || !this.queue.closed) {
      this.#fail(`Call ${index} rejected with ${describeValue(reason)}`)
    }
  }

  /** `quiet` tells that everything has settled, so that a call that has not must be waiting. */
  interrupt(index: number, quiet: boolean): void {
    const call = this.calls[index]
    if (call === undefined) throw new Error(`Missing call ${index}`)
    call.doomed = quiet && !call.settled
    if (call.doomed) this.#run.reached.doomed += 1
    this.#run.trace.record('interrupt', {
      call: index,
      source: call.source.kind,
      doomed: call.doomed,
    })
    call.source.interrupt(index)
  }

  /** Interrupts half of a crowd that waits, in any order, while the other side arrives. */
  async storm(side: 'enqueue' | 'dequeue'): Promise<void> {
    const { random } = this.#run
    const first = this.calls.length
    for (let index = 0; index < CROWD; index += 1) this.start(side)
    for (const [step, offset] of shuffledIndexes(CROWD, random).entries()) {
      const quiet = step % 8 === 0
      if (quiet) await this.verify()
      if (random.next() < 0.5) this.interrupt(first + offset, quiet)
      else {
        this.start(side === 'enqueue' ? 'dequeue' : 'enqueue')
        // If this call was served at once, its interruption comes too late to matter.
        if (random.next() < 0.5) this.interrupt(this.calls.length - 1, false)
      }
    }
  }

  /** Once everything has settled, every value has to be with its one owner. */
  async verify(): Promise<void> {
    await nextTurn()
    if (this.#failure !== undefined) throw this.#failure
    this.#ledger.verify(this.queue)
  }

  async finish(): Promise<void> {
    this.#run.reached.retained += this.queue.snapshot().buffered
    this.end()
    while (this.tryDequeue());
    await Promise.all(this.#settled)
    await this.verify()
    verifyNobodyWaits(this.queue)
    const received = this.#received.filter((id) => id !== undefined)
    const late = received.findIndex((id, index) => id < (received[index - 1] ?? 0))
    if (late > 0) {
      throw new Error(`Value ${received[late]} was delivered after value ${received[late - 1]}`)
    }
    this.#run.reached.delivered += this.#ledger.count('consumer')
    this.#run.reached.returned += this.#ledger.count('returned')
    this.#run.reached.discarded += this.#ledger.count('discarded')
    this.#run.trace.record('finished', {
      delivered: this.#ledger.count('consumer'),
      returned: this.#ledger.count('returned'),
      discarded: this.#ledger.count('discarded'),
    })
  }
}

export function queueStorm({ size, create = createQueue }: QueueWorkloadOptions): Workload {
  return {
    name: 'queue-storm',
    description: 'Interrupt crowds on both sides of handoffs, and account for every value once',
    minimum: size,
    seed: 255n,
    async run({ seed, trace }): Promise<WorkloadReport> {
      const run: QueueRun<Situation> = {
        create,
        random: createSeededRandom(seed),
        trace,
        probe: createRetentionProbe(),
        reached: reached(),
      }
      let operations = 0
      let retained = 0
      // The scopes keep their errors, and V8 keeps every caller of an error until its stack is read.
      const { stackTraceLimit } = Error
      Error.stackTraceLimit = 0
      try {
        for (let index = 0; operations < size; index += 1) {
          const capacity = index % 2 === 0 ? 0 : 4
          trace.record('round', { round: index, capacity })
          const round = new Round(run, capacity)
          try {
            // The producers come last, so that the queue still holds values when it ends.
            await round.storm('dequeue')
            await round.storm('enqueue')
            await round.finish()
            operations += round.calls.length
            if (index % ROUNDS_PER_PROBE === 0 || operations >= size) {
              retained = Math.max(retained, await verifyRetained(run))
            }
          } finally {
            for (const { source } of round.calls) source.dispose()
          }
        }
      } finally {
        Error.stackTraceLimit = stackTraceLimit
      }
      verifyCoverage(run)
      return { operations, retained }
    },
  }
}
