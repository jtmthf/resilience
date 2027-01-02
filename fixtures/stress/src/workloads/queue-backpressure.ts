import { WaiterLimitError, type Queue, type QueueEvent } from '@resiliencejs/admission'
import { createSeededRandom } from '@resiliencejs/schedule/testing'
import { ClosedError } from '@resiliencejs/sync'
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
import { nextTurn, randomInteger } from '../semaphore.ts'
import { verifyCoverage, verifyRetained } from '../verify.ts'

const CAPACITY = { count: 16, weight: 64 }
const MARKS = { count: { high: 12, low: 4 }, weight: { high: 48, low: 16 } }
const MAX_WEIGHT = 8
const MAX_PRODUCERS = 24
/** Sources that wait at once. More than may wait with a value, so that some are refused. */
const MAX_SOURCES = 64
const ROUND_STEPS = 1_000
/** Odd, so that both ways to end a round are measured. */
const ROUNDS_PER_PROBE = 9

interface Value {
  readonly id: number
  readonly weight: number
}

interface Producer {
  readonly interruption: InterruptionSource
  done: boolean
}

type Situation =
  | 'paused'
  | 'resumed'
  | 'interrupted'
  | 'refused'
  | 'closedWhilePaused'
  | 'closedWithProducers'
  | 'recovered'

const reached = (): Record<Situation, number> => ({
  paused: 0,
  resumed: 0,
  interrupted: 0,
  refused: 0,
  closedWhilePaused: 0,
  closedWithProducers: 0,
  recovered: 0,
})

/** Producers that read a value only once the queue is ready, and a consumer that is at times too slow. */
class Round {
  readonly producers: Producer[] = []
  readonly queue: Queue<Value>
  readonly #run: QueueRun<Situation>
  readonly #ledger = new Ledger()
  readonly #runs: Promise<void>[] = []
  #active: number[] = []
  #paused = false
  #failure: Error | undefined

  constructor(run: QueueRun<Situation>) {
    this.#run = run
    this.queue = run.create<Value>({
      capacity: CAPACITY,
      weight: ({ weight }) => weight,
      waiters: { producers: MAX_PRODUCERS },
      watermarks: MARKS,
      onDiscard: ({ id }) => this.#ledger.settle(id, 'discarded'),
      onEvent: (event) => this.#observe(event),
    })
  }

  #fail(message: string): void {
    this.#failure ??= new Error(message)
  }

  /** Each pause and recovery has to follow the other, at its own mark. */
  #observe({ type, buffered, bufferedWeight, closed }: QueueEvent): void {
    if (type !== 'intake.paused' && type !== 'intake.resumed') return
    const pauses = type === 'intake.paused'
    const isHigh = buffered >= MARKS.count.high || bufferedWeight >= MARKS.weight.high
    const isLow = buffered <= MARKS.count.low && bufferedWeight <= MARKS.weight.low
    if (closed || pauses === this.#paused || (pauses ? !isHigh : !isLow)) {
      this.#fail(`Unexpected ${type} at buffered=${buffered} bufferedWeight=${bufferedWeight}`)
    }
    this.#paused = pauses
    this.#run.reached[pauses ? 'paused' : 'resumed'] += 1
  }

  #start(): void {
    const index = this.producers.length
    const producer = { interruption: createRandomSource(this.#run.random), done: false }
    this.producers.push(producer)
    this.#active.push(index)
    const weight = randomInteger(this.#run.random, { min: 1, max: MAX_WEIGHT })
    this.#run.trace.record('produce', { producer: index, weight })
    const run = this.#produce(producer, weight).catch((reason: unknown) => {
      const isOwn = reason === index && producer.interruption.applied()
      if (isOwn) this.#run.reached.interrupted += 1
      else if (WaiterLimitError.is(reason)) this.#run.reached.refused += 1
      else if (!ClosedError.is(reason) || !this.queue.closed) {
        this.#fail(`Producer ${index} rejected with ${describeValue(reason)}`)
      }
    })
    this.#runs.push(
      run.then(() => {
        producer.done = true
      }),
    )
  }

  async #produce({ interruption: { waitOptions } }: Producer, weight: number): Promise<void> {
    const ready = this.queue.whenReady({ ...waitOptions, weight })
    this.#run.probe.track(ready)
    await ready
    const value = { id: this.#ledger.offer(), weight }
    this.#run.probe.track(value)
    try {
      const accepted = this.queue.enqueue(value, waitOptions)
      this.#run.probe.track(accepted)
      await accepted
    } catch (error) {
      this.#ledger.settle(value.id, 'returned')
      throw error
    }
  }

  #interrupt(): void {
    const index = this.#active[Math.floor(this.#run.random.next() * this.#active.length)]
    if (index === undefined) return
    this.#run.trace.record('interrupt', { producer: index })
    this.producers[index]?.interruption.interrupt(index)
  }

  #take(): boolean {
    const result = this.queue.tryDequeue()
    if (result.kind !== 'item') return false
    this.#ledger.settle(result.value.id, 'consumer')
    return true
  }

  /** @throws {Error} if anything went wrong so far, or the queue exceeds its bounds. */
  #check(): void {
    if (this.#failure !== undefined) throw this.#failure
    const { buffered, bufferedWeight, waitingProducers, intakePaused } = this.queue.snapshot()
    if (
      buffered > CAPACITY.count ||
      bufferedWeight > CAPACITY.weight ||
      waitingProducers > MAX_PRODUCERS
    ) {
      throw new Error(
        `Exceeded bounds with buffered=${buffered} bufferedWeight=${bufferedWeight} waitingProducers=${waitingProducers}`,
      )
    }
    if (intakePaused !== this.#paused) {
      throw new Error(`Expected intakePaused=${this.#paused}, received ${intakePaused}`)
    }
  }

  async #settle(): Promise<void> {
    await nextTurn()
    this.#active = this.#active.filter((index) => this.producers[index]?.done === false)
  }

  async run(): Promise<void> {
    for (let step = 0; step < ROUND_STEPS; step += 1) {
      // The consumer falls behind and catches up in turn.
      const isSlow = step % 200 < 100
      const choice = this.#run.random.next()
      if (choice < 0.1) await this.#settle()
      else if (choice < 0.2) this.#interrupt()
      else if (choice < (isSlow ? 0.8 : 0.4)) {
        if (this.#active.length < MAX_SOURCES) this.#start()
      } else this.#take()
      this.#check()
    }
  }

  /** While a consumer keeps taking values, intake resumes and every producer gets its turn. */
  async recover(): Promise<void> {
    await this.#settle()
    while (this.#take() || this.#active.length > 0) {
      const { length } = this.#active
      const { buffered } = this.queue.snapshot()
      await this.#settle()
      this.#check()
      if (length > 0 && buffered === 0 && this.queue.snapshot().buffered === 0) {
        if (this.#active.length === length) throw new Error(`${length} producers made no progress`)
      }
    }
    if (this.queue.snapshot().intakePaused) throw new Error('Intake stayed paused when empty')
    this.#run.reached.recovered += 1
    await this.#verify()
  }

  /** Tells more producers that the queue is ready than it has space for, so that some have to wait. */
  async press(): Promise<void> {
    while (this.queue.snapshot().intakePaused && this.#take());
    for (let count = 0; count < CAPACITY.count + MAX_PRODUCERS / 2; count += 1) this.#start()
    await this.#settle()
    this.#check()
  }

  async end(): Promise<void> {
    const { intakePaused, waitingProducers } = this.queue.snapshot()
    if (intakePaused) this.#run.reached.closedWhilePaused += 1
    if (waitingProducers > 0) this.#run.reached.closedWithProducers += 1
    const disposes = this.#run.random.next() < 0.5
    this.#run.trace.record('end', { disposes, intakePaused, waitingProducers })
    if (disposes) this.queue.dispose()
    else this.queue.close()
    verifyNobodyWaits(this.queue)
    while (this.#take());
    await this.#verify()
  }

  async #verify(): Promise<void> {
    await Promise.all(this.#runs)
    this.#check()
    verifyNobodyWaits(this.queue)
    this.#ledger.verify(this.queue)
  }
}

export function queueBackpressure({ size, create = createQueue }: QueueWorkloadOptions): Workload {
  return {
    name: 'queue-backpressure',
    description: 'Pause and resume producers that are interrupted, then close the queue',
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
      for (let index = 0; operations < size; index += 1) {
        trace.record('round', { round: index })
        const round = new Round(run)
        try {
          await round.run()
          // Half of the queues are closed under pressure and the others once it is gone.
          const recovers = index % 2 === 0
          if (recovers) await round.recover()
          else {
            await round.press()
            await round.end()
          }
          operations += round.producers.length
          if (index % ROUNDS_PER_PROBE === 0 || operations >= size) {
            retained = Math.max(retained, await verifyRetained(run))
          }
          if (recovers) await round.end()
        } finally {
          for (const { interruption } of round.producers) interruption.dispose()
        }
      }
      verifyCoverage(run)
      return { operations, retained }
    },
  }
}
