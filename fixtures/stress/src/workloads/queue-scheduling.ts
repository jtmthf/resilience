import type {
  OverflowAction,
  Queue,
  QueueOptions,
  QueueOverflow,
  ScheduleDecision,
  SchedulerView,
} from '@resiliencejs/admission'
import { createSeededRandom } from '@resiliencejs/schedule/testing'
import { Duration } from '@resiliencejs/time'
import { createVirtualClock, type VirtualClock } from '@resiliencejs/time/testing'
import type { Workload, WorkloadReport } from '../harness.ts'
import { createQueue, Ledger, type QueueRun, type QueueWorkloadOptions } from '../queues.ts'
import { createRetentionProbe } from '../retention.ts'
import { randomInteger } from '../semaphore.ts'
import { verifyCoverage, verifyRetained } from '../verify.ts'

const CAPACITY = { count: 24, weight: 60 }
const MAX_WEIGHT = 12
const SHARES: Readonly<Record<string, number>> = { a: 2, b: 5, c: 12 }
const shareOf = (group: string): number => SHARES[group] ?? 1
/** Retention is measured this often in each part of a run. */
const PROBES = 5

interface Job {
  readonly id: number
  readonly group: string
  readonly weight: number
  readonly rank: number
  /** In milliseconds on the clock of the run, as are all instants here. */
  readonly end: number
  /** A scheduler holds the job back until then. */
  readonly ready: number
  readonly at: number
}

type Situation =
  | 'expired'
  | 'evictedSeveral'
  | 'agedPastHigherRank'
  | 'expiredDuringSelection'
  | 'heldBack'
  | 'refused'

const reached = (): Record<Situation, number> => ({
  expired: 0,
  evictedSeveral: 0,
  agedPastHigherRank: 0,
  expiredDuringSelection: 0,
  heldBack: 0,
  refused: 0,
})

/** Priorities rise by one per second, so only the instant of arrival matters to compare two. */
const agedRank = ({ rank, at }: Job): number => rank * 1_000 - at

/** The first of those that rank highest. */
function best(jobs: readonly Job[]): Job | undefined {
  return jobs.toSorted((left, right) => agedRank(right) - agedRank(left))[0]
}

const weightOf = (jobs: readonly Job[]): number =>
  jobs.reduce((total, { weight }) => total + weight, 0)

const fits = (jobs: readonly Job[], incoming: Job): boolean =>
  jobs.length < CAPACITY.count && weightOf(jobs) + incoming.weight <= CAPACITY.weight

/** As many of the candidates as have to leave, in this order, or undefined if all are too few. */
function victimsOf(
  candidates: readonly Job[],
  { jobs, incoming }: { readonly jobs: readonly Job[]; readonly incoming: Job },
): readonly Job[] | undefined {
  for (let count = 1; count <= candidates.length; count += 1) {
    const victims = candidates.slice(0, count)
    const left = jobs.filter((job) => !victims.includes(job))
    if (fits(left, incoming)) return victims
  }
  return undefined
}

type Variant = 'aging' | 'fair' | 'scheduled'

/**
 * Compares a long-lived queue with a list of the jobs that it should hold. Its timers are late at
 * random, so expired jobs often are still there when a call looks for the next one.
 */
class Comparison {
  readonly queue: Queue<Job>
  readonly #variant: Variant
  readonly #clock: VirtualClock = createVirtualClock()
  readonly #run: QueueRun<Situation>
  readonly #ledger = new Ledger()
  /** Oldest first, including expired ones that the queue has yet to report. */
  #jobs: Job[] = []
  /** What the queue has to evict next. */
  #victims: readonly Job[] = []
  /** What the scheduler chose for each group when it was last asked, and when that was. */
  readonly #choices = new Map<string, Job>()
  #decidedAt = 0
  /** The weight that each group received since another was last served or idle, as `other group`. */
  readonly #passed = new Map<string, number>()
  #failure: Error | undefined

  constructor(run: QueueRun<Situation>, variant: Variant) {
    this.#run = run
    this.#variant = variant
    this.queue = run.create<Job>({
      capacity: CAPACITY,
      weight: ({ weight }) => weight,
      ...this.#orderOf(variant),
      time: {
        monotonicNow: () => this.#clock.monotonicNow(),
        schedule: (delay, callback) =>
          this.#clock.schedule(
            delay.add(
              Duration.milliseconds(randomInteger(this.#run.random, { min: 0, max: 4_000 })),
            ),
            callback,
          ),
      },
      onDiscard: (job, reason) => this.#discarded(job, reason),
    })
  }

  #orderOf(variant: Variant): Pick<QueueOptions<Job>, 'order' | 'overflow' | 'waiters'> {
    const priority = ({ rank }: Job): number => rank
    if (variant === 'aging') {
      return { order: { priority, ageByOneEvery: '1s' }, overflow: 'evict-lowest' }
    }
    const groups = {
      fairBy: ({ group }: Job): string => group,
      share: ({ group }: Job): number => shareOf(group),
    }
    return {
      order:
        variant === 'fair'
          ? { ...groups, priority, ageByOneEvery: '1s' }
          : { ...groups, schedule: (view) => this.#schedule(view) },
      overflow: (overflow) => this.#overflow(overflow),
      waiters: { producers: 0 },
    }
  }

  get #now(): number {
    return Number(this.#clock.monotonicNow().nanoseconds / 1_000_000n)
  }

  #live(): Job[] {
    const now = this.#now
    return this.#jobs.filter(({ end }) => end > now)
  }

  #fail(message: string): void {
    this.#failure ??= new Error(message)
  }

  #discarded(job: Job, reason: string): void {
    this.#ledger.settle(job.id, 'discarded')
    const isExpired = job.end <= this.#now
    if (reason === 'expired') {
      this.#run.reached.expired += 1
      if (!isExpired) this.#fail(`Job ${job.id} expired too early`)
    } else if (isExpired || job !== this.#victims[0]) {
      this.#fail(`Job ${job.id} was evicted instead of ${this.#victims[0]?.id ?? 'none'}`)
    } else this.#victims = this.#victims.slice(1)
    this.#jobs = this.#jobs.filter((each) => each !== job)
  }

  /** Evicts the lowest priorities of any group, or refuses the job if it would be among them. */
  #overflow({ incoming, buffered }: QueueOverflow<Job>): OverflowAction<Job> {
    const jobs = buffered.map(({ value }) => value)
    const live = this.#live()
    if (jobs.length !== live.length || jobs.some((job, index) => job !== live[index])) {
      this.#fail('The overflow strategy saw other jobs than those that are live')
    }
    const victims = this.#lowestFor(incoming.value)
    if (victims === undefined) return { kind: 'reject' }
    return { kind: 'evict', entries: buffered.filter(({ value }) => victims.includes(value)) }
  }

  /** Which live jobs have to leave for this one, the newest first among equals. */
  #lowestFor(incoming: Job): readonly Job[] | undefined {
    const jobs = this.#live()
    const lower = jobs
      .filter((job) => agedRank(job) < agedRank(incoming))
      .toReversed()
      .toSorted((left, right) => agedRank(left) - agedRank(right))
    return victimsOf(lower, { jobs, incoming })
  }

  /** Selects the highest rank that is ready. Time can pass meanwhile, as it does in slow code. */
  #schedule({ eligible, now }: SchedulerView<Job>): ScheduleDecision<Job> {
    this.#decidedAt = Number(now.nanoseconds / 1_000_000n)
    if (eligible.some(({ value }) => value.end <= this.#decidedAt)) {
      this.#fail('The scheduler saw an expired job')
    }
    const jobs = eligible.map(({ value }) => value)
    const selected = best(jobs.filter(({ ready }) => ready <= this.#decidedAt))
    if (this.#run.random.next() < 0.2) this.#advance(1_000)
    const entry = eligible.find(({ value }) => value === selected)
    for (const { group } of jobs) this.#choices.delete(group)
    if (entry !== undefined) {
      this.#choices.set(entry.value.group, entry.value)
      if (entry.value.end <= this.#now) this.#run.reached.expiredDuringSelection += 1
      return { kind: 'select', entry }
    }
    const [next] = jobs.toSorted((left, right) => left.ready - right.ready)
    if (next === undefined) return { kind: 'wait' }
    return { kind: 'wake', at: now.add(Duration.milliseconds(next.ready - this.#decidedAt)) }
  }

  #advance(max: number): void {
    const elapsed = randomInteger(this.#run.random, { min: 0, max })
    this.#clock.advanceBy(Duration.milliseconds(elapsed))
  }

  offer(): void {
    const lifetime = randomInteger(this.#run.random, { min: 500, max: 8_000 })
    const at = this.#now
    const job: Job = {
      id: this.#ledger.offer(),
      group: ['a', 'b', 'c'][randomInteger(this.#run.random, { min: 0, max: 2 })] ?? 'a',
      weight: randomInteger(this.#run.random, { min: 1, max: MAX_WEIGHT }),
      rank: randomInteger(this.#run.random, { min: -2, max: 4 }),
      end: at + lifetime,
      ready: at + randomInteger(this.#run.random, { min: 0, max: 3_000 }),
      at,
    }
    this.#run.probe.track(job)
    const { id, group, weight, rank } = job
    this.#run.trace.record('offer', { id, group, weight, rank, at, end: job.end })
    let expected = 'accepted'
    this.#victims = []
    if (!fits(this.#live(), job)) {
      const victims = this.#lowestFor(job)
      if (victims === undefined) {
        expected = this.#variant === 'aging' ? 'discarded' : 'full'
        if (expected === 'discarded') this.#victims = [job]
        this.#run.reached.refused += 1
      } else {
        this.#victims = this.#jobs.filter((each) => victims.includes(each))
        if (victims.length > 1) this.#run.reached.evictedSeveral += 1
      }
    }
    const { kind } = this.queue.tryEnqueue(job, {
      item: { lifetime: Duration.milliseconds(lifetime) },
    })
    if (kind !== expected) throw new Error(`Expected job ${id} to be ${expected}, received ${kind}`)
    if (this.#victims[0] !== undefined) throw new Error(`Job ${this.#victims[0].id} was kept`)
    if (kind === 'accepted') this.#jobs.push(job)
    else if (kind === 'full') this.#ledger.settle(id, 'returned')
  }

  /** Takes the next job and returns whether there was any. */
  take(): boolean {
    const result = this.queue.tryDequeue()
    const live = this.#live()
    if (result.kind !== 'item') {
      this.#run.trace.record('take', { at: this.#now, result: result.kind })
      const missed = live.find(
        ({ ready }) => this.#variant !== 'scheduled' || ready <= this.#decidedAt,
      )
      if (missed !== undefined) throw new Error(`Job ${missed.id} was not delivered`)
      if (live.length > 0) this.#run.reached.heldBack += 1
      return false
    }
    const job = result.value
    this.#run.trace.record('take', { at: this.#now, id: job.id })
    this.#ledger.settle(job.id, 'consumer')
    if (!live.includes(job)) throw new Error(`Job ${job.id} was delivered after it had expired`)
    const rivals =
      this.#variant === 'aging' ? live : live.filter(({ group }) => group === job.group)
    const next = this.#variant === 'scheduled' ? this.#choices.get(job.group) : best(rivals)
    if (next !== job) {
      throw new Error(`Job ${job.id} was delivered instead of ${next?.id ?? 'none'}`)
    }
    if (rivals.some(({ rank }) => rank > job.rank)) this.#run.reached.agedPastHigherRank += 1
    this.#jobs = this.#jobs.filter((each) => each !== job)
    if (this.#variant === 'fair') this.#checkShares(job, live)
    return true
  }

  /** While two groups have live jobs, neither may run ahead by more than the documented bound. */
  #checkShares({ group, weight }: Job, live: readonly Job[]): void {
    for (const other of Object.keys(SHARES)) {
      this.#passed.delete(`${group} ${other}`)
      if (other === group) continue
      const lead = (this.#passed.get(`${other} ${group}`) ?? 0) + weight
      const isIdle = !live.some((job) => job.group === other)
      this.#passed.set(`${other} ${group}`, isIdle ? 0 : lead)
      const bound = 1 + MAX_WEIGHT / shareOf(group) + MAX_WEIGHT / shareOf(other)
      if (!isIdle && lead / shareOf(group) > bound) {
        throw new Error(`Group ${other} waited while group ${group} received ${lead}`)
      }
    }
  }

  /** Lets time pass, which makes a group idle once its jobs have expired. */
  elapse(max: number): void {
    this.#advance(max)
    const live = this.#live()
    for (const pair of this.#passed.keys()) {
      if (pair.split(' ').some((group) => !live.some((job) => job.group === group))) {
        this.#passed.delete(pair)
      }
    }
  }

  verify(): void {
    if (this.#failure !== undefined) throw this.#failure
    const { buffered, bufferedWeight } = this.queue.snapshot()
    const weight = weightOf(this.#jobs)
    if (buffered !== this.#jobs.length || bufferedWeight !== weight) {
      throw new Error(
        `Expected buffered=${this.#jobs.length} bufferedWeight=${weight}, received buffered=${buffered} bufferedWeight=${bufferedWeight}`,
      )
    }
    if (buffered > CAPACITY.count || bufferedWeight > CAPACITY.weight) {
      throw new Error(`The queue holds ${buffered} jobs of weight ${bufferedWeight}`)
    }
  }

  /** Every job leaves while a consumer keeps asking and time passes. */
  drain(): void {
    while (this.#jobs.length > 0) {
      if (!this.take()) this.elapse(1_000)
      this.verify()
    }
    this.#ledger.verify(this.queue)
    if (this.#clock.pendingTimerCount > 0) throw new Error('An empty queue kept a timer')
    this.#passed.clear()
    this.#choices.clear()
  }
}

export function queueScheduling({ size, create = createQueue }: QueueWorkloadOptions): Workload {
  return {
    name: 'queue-scheduling',
    description: 'Age, select, evict and expire jobs with late timers, compared with a list',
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
      for (const variant of ['aging', 'fair', 'scheduled'] as const) {
        trace.record('variant', { variant })
        const comparison = new Comparison(run, variant)
        for (let part = 0; part < PROBES; part += 1) {
          for (let step = 0; step < size / (3 * PROBES); step += 1) {
            const choice = run.random.next()
            if (choice < 0.45) comparison.offer()
            else if (choice < 0.7) comparison.take()
            else comparison.elapse(600)
            comparison.verify()
            operations += 1
          }
          comparison.drain()
          retained = Math.max(retained, await verifyRetained(run))
        }
        comparison.queue.close()
      }
      verifyCoverage(run)
      return { operations, retained }
    },
  }
}
