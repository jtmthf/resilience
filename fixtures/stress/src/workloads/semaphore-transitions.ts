import { createSeededRandom } from '@resiliencejs/schedule/testing'
import type { Permit, Semaphore } from '@resiliencejs/sync'
import type { RandomSource } from '@resiliencejs/schedule'
import { describeValue } from '../describe.ts'
import type { Workload, WorkloadReport } from '../harness.ts'
import { createScopeSource, createSignalSource, type InterruptionSource } from '../interruption.ts'
import { createRetentionProbe, type RetentionProbe } from '../retention.ts'
import { SemaphoreModel, type ModelRequest } from '../semaphore-model.ts'
import {
  createSemaphore,
  nextTurn,
  randomInteger,
  releaseOnce,
  verifySemaphoreUsable,
  verifyState,
  type SemaphoreWorkloadOptions,
} from '../semaphore.ts'
import type { FailureTrace } from '../trace.ts'
import { verifyRetained } from '../verify.ts'

const MAX_CAPACITY = 16
/** Stops demand from outgrowing what owners can release while it is high. */
const MAX_PENDING = 256
/** How long demand stays high or low, so that the queue both fills and empties. */
const PHASE = 1_024
/** A tenth of the acquisitions shows a leak without spending the run on weak references. */
const TRACKING_INTERVAL = 10

interface Owner {
  readonly permit: Permit
  readonly request: ModelRequest
}

interface Interruptible {
  readonly request: ModelRequest
  readonly source: InterruptionSource
}

/** Applies each transition to a semaphore and its model, and compares them after every one. */
class TransitionRun {
  readonly #semaphore: Semaphore
  readonly #model: SemaphoreModel
  readonly #random: RandomSource
  readonly #trace: FailureTrace
  readonly #probe: RetentionProbe
  readonly #owners: Owner[] = []
  readonly #interruptible: Interruptible[] = []
  #transitions = 0
  #outstanding = 0
  #lastServed = -1
  #reservationsInterrupted = 0
  #timesFull = 0
  #timesEmptied = 0
  #emptied = true
  /** Found in a callback, where throwing would not reach the workload. */
  #failure: Error | undefined

  constructor({
    semaphore,
    random,
    trace,
    probe,
  }: {
    readonly semaphore: Semaphore
    readonly random: RandomSource
    readonly trace: FailureTrace
    readonly probe: RetentionProbe
  }) {
    this.#semaphore = semaphore
    this.#model = new SemaphoreModel(semaphore.capacity)
    this.#random = random
    this.#trace = trace
    this.#probe = probe
  }

  /** Successful acquisitions, releases and resizes. Interrupted and refused attempts do not count. */
  get transitions(): number {
    return this.#transitions
  }

  step(): void {
    const busy = Math.floor(this.#transitions / PHASE) % 2 === 0
    const choice = this.#random.next()
    if (choice < 0.1) this.#interrupt()
    else if (choice < 0.15) this.#tryAcquire()
    else if (choice < 0.25) this.#resize(randomInteger(this.#random, { min: 0, max: MAX_CAPACITY }))
    else if (choice < (busy ? 0.75 : 0.3)) this.#acquire()
    else this.#release()
    this.#check()
  }

  /** Fails a run whose random choices missed the states that defects hide in. */
  verifyCoverage(): void {
    const reached = {
      reservationsInterrupted: this.#reservationsInterrupted,
      timesFull: this.#timesFull,
      timesEmptied: this.#timesEmptied,
    }
    this.#trace.record('coverage', reached)
    for (const [state, count] of Object.entries(reached)) {
      if (count === 0) throw new Error(`The random transitions never reached ${state}`)
    }
  }

  /** Lets reservations become ownership. */
  async settle(turn: () => Promise<void>): Promise<void> {
    await turn()
    this.#model.fulfill()
    this.#check()
  }

  /** Restores the capacity and releases every owner until nobody is left. */
  async drain(): Promise<void> {
    this.#resize(MAX_CAPACITY)
    this.#check()
    await this.settle(nextTurn)
    while (this.#outstanding > 0 || this.#owners.length > 0) {
      if (this.#owners.length === 0) {
        throw new Error(`${this.#outstanding} callers wait although nobody holds a permit`)
      }
      while (this.#owners.length > 0) this.#release()
      this.#check()
      await this.settle(nextTurn)
    }
  }

  #weight(): number {
    // Squaring favors light callers, so that several owners often share the capacity.
    return 1 + Math.floor(this.#random.next() ** 2 * MAX_CAPACITY)
  }

  #acquire(): void {
    if (this.#model.pending >= MAX_PENDING) return
    const weight = this.#weight()
    const source = this.#source()
    const waits = !this.#model.admits(weight)
    const request = this.#model.acquire(weight)
    this.#trace.record('acquire', {
      caller: request.id,
      weight,
      source: source?.kind ?? 'none',
    })
    const wait = this.#semaphore.acquire({ ...source?.waitOptions, weight })
    if (request.id % TRACKING_INTERVAL === 0) this.#probe.track(wait)
    if (source !== undefined && waits) this.#interruptible.push({ request, source })
    this.#outstanding += 1
    wait.then(
      (permit) => {
        this.#outstanding -= 1
        this.#transitions += 1
        source?.dispose()
        this.#owners.push({ permit, request })
        if (!waits) return
        if (request.id < this.#lastServed) {
          this.#fail(`Caller ${request.id} was served after caller ${this.#lastServed}`)
        }
        this.#lastServed = request.id
      },
      (reason: unknown) => {
        this.#outstanding -= 1
        if (request.state !== 'ended' || reason !== request.id) {
          this.#fail(`Caller ${request.id} rejected with ${describeValue(reason)}`)
        }
      },
    )
  }

  #source(): InterruptionSource | undefined {
    const choice = this.#random.next()
    if (choice < 0.3) return createSignalSource()
    if (choice < 0.6) return createScopeSource()
    return undefined
  }

  #tryAcquire(): void {
    const weight = this.#weight()
    const admitted = this.#model.admits(weight)
    this.#trace.record('tryAcquire', { weight, admitted })
    const permit = this.#semaphore.tryAcquire({ weight })
    if ((permit !== undefined) !== admitted) {
      throw new Error(`Expected tryAcquire to ${admitted ? 'admit' : 'refuse'} weight ${weight}`)
    }
    if (permit === undefined) return
    this.#transitions += 1
    this.#owners.push({ permit, request: this.#model.acquire(weight) })
  }

  #release(): void {
    const index = randomInteger(this.#random, { min: 0, max: Math.max(0, this.#owners.length - 1) })
    const [owner] = this.#owners.splice(index, 1)
    if (owner === undefined) return
    const { permit, request } = owner
    this.#transitions += 1
    this.#trace.record('release', { caller: request.id, weight: request.weight })
    releaseOnce(permit)
    this.#model.release(request)
  }

  #resize(capacity: number): void {
    this.#transitions += 1
    this.#trace.record('resize', { capacity })
    this.#semaphore.resize(capacity)
    this.#model.resize(capacity)
  }

  /**
   * Interrupts a waiting or reserved caller. Those already served are dropped as they are found.
   * Half the time it takes the oldest, because only the callers at the front have reservations.
   */
  #interrupt(): void {
    const oldest = this.#random.next() < 0.5
    while (this.#interruptible.length > 0) {
      const max = oldest ? 0 : this.#interruptible.length - 1
      const index = randomInteger(this.#random, { min: 0, max })
      for (const { request, source } of this.#interruptible.splice(index, 1)) {
        const { state } = request
        if (!this.#model.interrupt(request)) continue
        this.#trace.record('interrupt', { caller: request.id, state, source: source.kind })
        source.interrupt(request.id)
        if (state === 'reserved') this.#reservationsInterrupted += 1
        return
      }
    }
  }

  #fail(message: string): void {
    this.#failure ??= new Error(message)
  }

  #check(): void {
    if (this.#failure !== undefined) throw this.#failure
    verifyState(this.#semaphore, this.#model)
    const { pending } = this.#model
    if (this.#emptied && pending === MAX_PENDING) {
      this.#timesFull += 1
      this.#emptied = false
    } else if (!this.#emptied && pending === 0) {
      this.#timesEmptied += 1
      this.#emptied = true
    }
  }
}

export function semaphoreTransitions({
  size,
  create = createSemaphore,
}: SemaphoreWorkloadOptions): Workload {
  return {
    name: 'semaphore-transitions',
    description: 'Compare random acquires, releases, resizes and interruptions with a model',
    minimum: size,
    seed: 165n,
    async run({ seed, trace }): Promise<WorkloadReport> {
      const semaphore = create(MAX_CAPACITY)
      const probe = createRetentionProbe()
      const random = createSeededRandom(seed)
      const run = new TransitionRun({ semaphore, random, trace, probe })
      for (let steps = 1; run.transitions < size; steps += 1) {
        run.step()
        if (steps % 4_096 === 0) await run.settle(nextTurn)
        else if (random.next() < 0.5) await run.settle(() => Promise.resolve())
      }
      // Draining adds transitions, so the count that the report claims is taken first.
      const operations = run.transitions
      run.verifyCoverage()
      await run.drain()
      trace.record('quiescent', { operations })
      const retained = await verifyRetained({ probe, trace })
      await verifySemaphoreUsable({ semaphore, trace })
      return { operations, retained }
    },
  }
}
