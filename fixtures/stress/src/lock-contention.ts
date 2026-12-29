import { createSeededRandom } from '@resiliencejs/schedule/testing'
import type { RandomSource } from '@resiliencejs/schedule'
import type { Permit, WaitOptions } from '@resiliencejs/sync'
import { describeValue } from './describe.ts'
import type { Workload, WorkloadReport } from './harness.ts'
import { createRandomSource, type InterruptionSource } from './interruption.ts'
import { createRetentionProbe, type RetentionProbe } from './retention.ts'
import { nextTurn, randomInteger, releaseOnce } from './semaphore.ts'
import type { FailureTrace } from './trace.ts'
import { verifyRetained } from './verify.ts'

/** New callers keep this many waiting until the run drains, so that the lock is never idle. */
const WAITING = 64
/** More than the microtasks from a release until the next owner's callback has its permit. */
const SETTLING_TURNS = 4

type Mode = 'read' | 'write'

/** The operations that mutexes and read-write locks have in common. */
export interface ContendedLock {
  readonly acquire: (mode: Mode, options: WaitOptions) => Promise<Permit>
  readonly tryAcquire: (mode: Mode) => Permit | undefined
}

export interface LockWorkloadOptions<Lock> {
  /** How many callers to serve under contention. */
  readonly size: number
  /** Replaces the lock, so that a test can break it. */
  readonly create?: () => Lock
}

interface Caller {
  readonly id: number
  readonly mode: Mode
  readonly source: InterruptionSource
  /** What the lock should have done with it. */
  expected: 'waiting' | 'admitted' | 'interrupted'
  /** Its permit, and the checking balance once it took the lock. */
  owned?: { readonly permit: Permit; readonly checking: number }
}

/** Differs between callers, so that no two updates can cancel out. */
function amountOf({ id }: Caller): number {
  return 1 + id
}

export type Coverage = 'reads' | 'writes' | 'reservationsInterrupted' | 'readersJoined'

/** Keeps callers waiting for one lock and checks who holds it after each release or interruption. */
class ContentionRun {
  readonly #lock: ContendedLock
  readonly #random: RandomSource
  readonly #trace: FailureTrace
  readonly #probe: RetentionProbe
  readonly #reads: number
  readonly #waiting: Caller[] = []
  readonly #admitted: Caller[] = []
  readonly #reached: Record<Coverage, number> = {
    reads: 0,
    writes: 0,
    reservationsInterrupted: 0,
    readersJoined: 0,
  }
  /** Writers transfer between the balances for as long as they hold the lock. Their sum starts at zero. */
  #checking = 0
  #savings = 0
  #arrivals = 0
  #lastOwner = -1
  #interrupted = 0
  #rejected = 0
  /** Found in a callback, where throwing would not reach the workload. */
  #failure: Error | undefined

  constructor({
    lock,
    random,
    trace,
    probe,
    reads,
  }: {
    readonly lock: ContendedLock
    readonly random: RandomSource
    readonly trace: FailureTrace
    readonly probe: RetentionProbe
    /** The share of callers that read. */
    readonly reads: number
  }) {
    this.#lock = lock
    this.#random = random
    this.#trace = trace
    this.#probe = probe
    this.#reads = reads
  }

  get served(): number {
    return this.#reached.reads + this.#reached.writes
  }

  /** Queues callers until enough are waiting. */
  async fill(): Promise<void> {
    while (this.#waiting.length < WAITING) this.#arrive()
    await this.#check()
  }

  /** Releases an owner or interrupts a caller, and replaces whoever stopped waiting. */
  async step(): Promise<void> {
    const choice = this.#random.next()
    if (choice < 0.1) this.#interruptWaiting(0)
    else if (choice < 0.2) {
      this.#interruptWaiting(randomInteger(this.#random, { min: 0, max: WAITING - 1 }))
    } else {
      this.#releaseAny()
      if (choice < 0.3) this.#interruptReserved()
    }
    await this.fill()
  }

  /** Releases every owner until nobody is left, which needs no further arrivals. */
  async drain(): Promise<void> {
    while (this.#admitted.length > 0) {
      this.#releaseAny()
      await this.#check()
    }
  }

  /** Fails a run whose random choices missed the states that defects hide in. */
  verifyCoverage(states: readonly Coverage[]): void {
    this.#trace.record('coverage', this.#reached)
    for (const state of states) {
      if (this.#reached[state] === 0) throw new Error(`The run never reached ${state}`)
    }
  }

  #compatible(mode: Mode): boolean {
    return (
      this.#admitted.length === 0 ||
      (mode === 'read' && this.#admitted.every((owner) => owner.mode === 'read'))
    )
  }

  #arrive(): void {
    const caller: Caller = {
      id: this.#arrivals++,
      mode: this.#random.next() < this.#reads ? 'read' : 'write',
      source: createRandomSource(this.#random),
      expected: 'waiting',
    }
    const { id, mode, source } = caller
    this.#trace.record('arrive', { caller: id, mode, source: source.kind })
    this.#waiting.push(caller)
    this.#admit()
    const wait = this.#lock.acquire(mode, source.waitOptions)
    this.#probe.track(wait)
    wait.then(
      (permit) => {
        // These checks follow the permits, not what this run expects of the lock.
        if (this.#checking + this.#savings !== 0) {
          this.#fail(`Caller ${id} saw an unfinished update`)
        }
        if (mode === 'write') this.#checking -= amountOf(caller)
        if (caller.expected !== 'admitted') {
          this.#fail(`Caller ${id} received the lock while ${caller.expected}`)
        }
        if (id < this.#lastOwner) {
          this.#fail(`Caller ${id} was served after caller ${this.#lastOwner}`)
        }
        this.#lastOwner = id
        caller.owned = { permit, checking: this.#checking }
      },
      (reason: unknown) => {
        this.#rejected += 1
        if (caller.expected !== 'interrupted' || reason !== id) {
          this.#fail(`Caller ${id} rejected with ${describeValue(reason)}`)
        }
      },
    )
  }

  /** Admits callers in arrival order until one conflicts with those admitted before it. */
  #admit(): void {
    let [head] = this.#waiting
    while (head !== undefined && this.#compatible(head.mode)) {
      head.expected = 'admitted'
      this.#admitted.push(head)
      this.#waiting.shift()
      head = this.#waiting[0]
    }
  }

  #releaseAny(): void {
    const index = randomInteger(this.#random, { min: 0, max: this.#admitted.length - 1 })
    for (const caller of this.#admitted.splice(index, 1)) {
      const { id, mode, source, owned } = caller
      if (owned === undefined) throw new Error(`Caller ${id} never received its permit`)
      this.#trace.record('release', { caller: id, mode })
      if (this.#checking !== owned.checking) {
        throw new Error(`Caller ${id} saw another update while it held the lock`)
      }
      if (mode === 'write') this.#savings += amountOf(caller)
      this.#reached[mode === 'read' ? 'reads' : 'writes'] += 1
      releaseOnce(owned.permit)
      source.dispose()
      this.#admit()
    }
  }

  #interruptWaiting(index: number): void {
    const [caller] = this.#waiting.splice(index, 1)
    if (caller === undefined) return
    const owners = this.#admitted.length
    this.#interrupt(caller)
    // Only a writer at the head can hold back callers that fit beside the owners.
    if (this.#admitted.length > owners) this.#reached.readersJoined += 1
  }

  /** Interrupts the first caller that has been admitted but does not know yet. */
  #interruptReserved(): void {
    const index = this.#admitted.findIndex(({ owned }) => owned === undefined)
    if (index === -1) return
    for (const caller of this.#admitted.splice(index, 1)) {
      this.#interrupt(caller)
      this.#reached.reservationsInterrupted += 1
    }
  }

  #interrupt(caller: Caller): void {
    const { id, mode, source, expected } = caller
    this.#trace.record('interrupt', { caller: id, mode, expected, source: source.kind })
    caller.expected = 'interrupted'
    this.#interrupted += 1
    this.#admit()
    source.interrupt(id)
    source.dispose()
  }

  #fail(message: string): void {
    this.#failure ??= new Error(message)
  }

  async #check(): Promise<void> {
    for (let turn = 0; turn < SETTLING_TURNS; turn += 1) await Promise.resolve()
    if (this.#failure !== undefined) throw this.#failure
    if (this.#rejected !== this.#interrupted) {
      throw new Error(`Expected ${this.#interrupted} rejected callers, received ${this.#rejected}`)
    }
    const owners = this.#admitted.filter(({ owned }) => owned !== undefined).length
    if (owners !== this.#admitted.length) {
      throw new Error(`Expected ${this.#admitted.length} owners, received ${owners}`)
    }
    const waiting = this.#waiting.length
    if (waiting === 0) return
    for (const mode of ['read', 'write'] as const) {
      if (this.#lock.tryAcquire(mode) !== undefined) {
        throw new Error(`An immediate ${mode} passed ${waiting} waiting callers`)
      }
    }
  }
}

export function lockContention({
  name,
  description,
  size,
  create,
  reads,
  coverage,
}: Pick<Workload, 'name' | 'description'> & {
  readonly size: number
  readonly create: () => ContendedLock
  readonly reads: number
  readonly coverage: readonly Coverage[]
}): Workload {
  return {
    name,
    description,
    minimum: size,
    seed: 170n,
    async run({ seed, trace }): Promise<WorkloadReport> {
      const lock = create()
      const probe = createRetentionProbe()
      const run = new ContentionRun({
        lock,
        random: createSeededRandom(seed),
        trace,
        probe,
        reads,
      })
      await run.fill()
      for (let steps = 1; run.served < size; steps += 1) {
        await run.step()
        if (steps % 1_024 === 0) await nextTurn()
      }
      // Draining serves callers without contention, so the count that the report claims is taken first.
      const operations = run.served
      run.verifyCoverage(coverage)
      await run.drain()
      trace.record('quiescent', { served: run.served })
      const retained = await verifyRetained({ probe, trace })
      const owner = lock.tryAcquire('write')
      if (owner === undefined) throw new Error('A drained lock refused exclusive access')
      const next = lock.acquire('write', {})
      trace.record('progress-wait')
      releaseOnce(owner)
      releaseOnce(await next)
      trace.record('progress')
      return { operations, retained }
    },
  }
}
