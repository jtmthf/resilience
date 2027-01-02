import { array, assert, constantFrom, nat, oneof, property, record } from 'fast-check'
import { ClosedError } from '@resiliencejs/sync'
import { Duration, MonotonicInstant } from '@resiliencejs/time'
import { createVirtualClock } from '@resiliencejs/time/testing'
import { expect, it } from '@fixture/test-runner'
import {
  Queue,
  QueueFullError,
  type OverflowAction,
  type QueueEvent,
  type QueueOptions,
  type QueueOverflow,
  type QueueScheduler,
} from '../src/index.js'
import { Rounds } from './rounds.js'

const CAPACITY = { count: 5, weight: 9 }
const MARKS = { count: { high: 4, low: 1 }, weight: { high: 7, low: 3 } }
const SHARES: Readonly<Record<string, number>> = { a: 1, b: 2, c: 4 }
const shareOf = (group: string) => SHARES[group] ?? 1

interface Job {
  readonly id: number
  readonly group: string
  readonly weight: number
  /** Grows by one for each second in the queue. */
  readonly rank: number
  /** In seconds. */
  readonly lifetime: number
  /** A scheduler holds the job back for this many seconds and a half, unless the queue is closed. */
  readonly delay: number
  /** What a function does if the job overflows. */
  readonly overflow: 'wait' | 'reject' | 'evict'
}

interface Entry {
  readonly job: Job
  readonly at: number
}

const seconds = (count: number) => Duration.milliseconds(count * 1_000)

/** As many of the lowest ranks as it takes. Takes the first of equal ones. */
function cheapest<T>(
  candidates: readonly T[],
  {
    rankOf,
    makesRoom,
  }: { rankOf: (each: T) => number; makesRoom: (left: readonly T[]) => boolean },
): T[] | undefined {
  const ranked = candidates.toSorted((left, right) => rankOf(left) - rankOf(right))
  for (let count = 1; count <= ranked.length; count++) {
    const victims = ranked.slice(0, count)
    if (makesRoom(candidates.filter((each) => !victims.includes(each)))) return victims
  }
  return undefined
}

const fits = (weights: readonly number[], incoming: number) =>
  weights.length < CAPACITY.count &&
  weights.reduce((total, weight) => total + weight, incoming) <= CAPACITY.weight

/** Evicts as many as it takes, whatever group they belong to. */
function decide({ incoming, buffered }: QueueOverflow<Job>): OverflowAction<Job> {
  if (incoming.value.overflow !== 'evict') return { kind: incoming.value.overflow }
  const entries = cheapest(buffered, {
    rankOf: ({ value }) => value.rank,
    makesRoom: (left) =>
      fits(
        left.map(({ weight }) => weight),
        incoming.weight,
      ),
  })
  return entries === undefined ? { kind: 'reject' } : { kind: 'evict', entries }
}

const HALF = 0.5

/** Selects the highest rank, which it ages itself, among the jobs that are ready. */
const ripest: QueueScheduler<Job> = ({ eligible, now, closed }) => {
  const timed = eligible.map((entry) => ({
    entry,
    at: entry.enqueuedAt.add(seconds(entry.value.delay + HALF)),
    rank: Number(now.since(entry.enqueuedAt).nanoseconds) / 1e9 + entry.value.rank,
  }))
  const [best] = timed
    .filter(({ at }) => closed || MonotonicInstant.compare(at, now) <= 0)
    .toSorted((left, right) => right.rank - left.rank)
  if (best !== undefined) return { kind: 'select', entry: best.entry }
  const [next] = timed.toSorted((left, right) => MonotonicInstant.compare(left.at, right.at))
  return next === undefined ? { kind: 'wait' } : { kind: 'wake', at: next.at }
}

interface Call {
  outcome: string
  readonly side: 'producer' | 'consumer' | 'watcher'
  readonly weight: number
  readonly job?: Job
}

interface Features {
  readonly grouped: boolean
  readonly scheduled: boolean
}

/** What callers are promised if they use these features together, with lists in place of everything else. */
class Rules {
  readonly calls: Call[] = []
  buffer: Entry[] = []
  readonly discards: string[] = []
  readonly turns: string[] = []
  /** The situations worth checking that came up. */
  readonly reached = new Set<string>()
  now = 0
  paused = false
  closed = false
  readonly #features: Features
  readonly #rounds: Rounds<Entry>

  constructor(features: Features) {
    this.#features = features
    this.#rounds = new Rounds<Entry>({
      groupOf: ({ job }) => (features.grouped ? job.group : ''),
      shareOf,
      weigh: ({ job }) => job.weight,
      next: (entries) => this.#best(entries),
    })
  }

  get weight(): number {
    return this.buffer.reduce((total, { job }) => total + job.weight, 0)
  }

  get groups(): number {
    return this.#features.grouped ? this.#rounds.groups : 0
  }

  pending(side: Call['side']): Call[] {
    return this.calls.filter((call) => call.side === side && call.outcome === 'pending')
  }

  /** What the rank has grown to, less what everyone gained since the start. */
  static rankOf = ({ job, at }: Entry): number => job.rank - at

  #best(entries: readonly Entry[]): Entry | undefined {
    const ready = this.#features.scheduled
      ? entries.filter(({ job, at }) => this.closed || at + job.delay + HALF <= this.now)
      : entries
    const [best] = ready.toSorted((left, right) => Rules.rankOf(right) - Rules.rankOf(left))
    if (ready.some(({ job }) => job.rank > (best?.job.rank ?? Infinity))) {
      this.reached.add('aged past a higher rank')
    }
    return best
  }

  #fits(weight: number): boolean {
    return fits(
      this.buffer.map(({ job }) => job.weight),
      weight,
    )
  }

  #isReady(weight: number): boolean {
    return !this.paused && this.pending('producer').length === 0 && this.#fits(weight)
  }

  #remove(entry: Entry): void {
    this.buffer = this.buffer.filter((each) => each !== entry)
    this.#rounds.remove(entry)
  }

  #discard(reason: string, entries: readonly Entry[]): void {
    for (const entry of entries) {
      this.#remove(entry)
      this.discards.push(`${entry.job.id} ${reason}`)
    }
  }

  #accept(job: Job, victims: readonly Entry[] = []): string {
    const entry = { job, at: this.now }
    // A group whose values all make way for another of its own keeps its turn.
    this.#rounds.add(entry)
    if (victims.length > 1) this.reached.add('evicted several')
    this.#discard(
      'overflow',
      this.buffer.filter((each) => victims.includes(each)),
    )
    this.buffer.push(entry)
    return 'accepted'
  }

  #overflow(job: Job): string {
    const makesRoom = (left: readonly Entry[]) =>
      fits(
        left.map((entry) => entry.job.weight),
        job.weight,
      )
    if (this.#features.grouped) {
      if (job.overflow === 'wait') return 'pending'
      const victims =
        job.overflow === 'evict'
          ? cheapest(this.buffer, { rankOf: (each) => each.job.rank, makesRoom })
          : undefined
      return victims === undefined ? 'full' : this.#accept(job, victims)
    }
    const lower = this.buffer.filter((each) => Rules.rankOf(each) < job.rank - this.now)
    const others = this.buffer.filter((each) => !lower.includes(each))
    const victims = cheapest(lower.toReversed(), {
      rankOf: Rules.rankOf,
      makesRoom: (left) => makesRoom([...left, ...others]),
    })
    if (victims !== undefined) return this.#accept(job, victims)
    this.discards.push(`${job.id} overflow`)
    return 'discarded'
  }

  #take(): string | undefined {
    const entry = this.#rounds.take()
    if (entry === undefined) {
      if (this.buffer.length > 0) this.reached.add('held back')
      return undefined
    }
    if (this.closed) this.reached.add('delivered after closing')
    this.#remove(entry)
    return `item ${entry.job.id}`
  }

  settle(): void {
    const endOf = ({ job, at }: Entry) => at + job.lifetime
    this.#discard(
      'expired',
      this.buffer
        .filter((entry) => endOf(entry) <= this.now)
        .toSorted((left, right) => endOf(left) - endOf(right)),
    )
    for (;;) {
      const [consumer] = this.pending('consumer')
      const [producer] = this.pending('producer')
      const taken = consumer && this.#take()
      if (consumer && taken !== undefined) consumer.outcome = taken
      else if (producer?.job && this.#fits(producer.weight)) {
        producer.outcome = this.#accept(producer.job)
      } else break
    }
    if (this.closed) {
      const ended = this.buffer.length === 0 ? this.pending('consumer') : []
      for (const call of ended) call.outcome = 'closed'
      return
    }
    const { count, weight } = MARKS
    const { length } = this.buffer
    const pauses = length >= count.high || this.weight >= weight.high
    const resumes = length <= count.low && this.weight <= weight.low
    if (this.paused ? resumes : pauses) {
      this.paused = !this.paused
      this.turns.push(this.paused ? 'intake.paused' : 'intake.resumed')
    }
    for (const watcher of this.pending('watcher')) {
      if (this.#isReady(watcher.weight)) watcher.outcome = 'ready'
    }
  }

  enqueue(job: Job): void {
    const call: Call = { outcome: 'closed', side: 'producer', weight: job.weight, job }
    if (!this.closed) {
      const overflows = this.pending('producer').length > 0 || !this.#fits(job.weight)
      call.outcome = overflows ? this.#overflow(job) : this.#accept(job)
    }
    this.calls.push(call)
    this.settle()
  }

  wait(side: 'consumer' | 'watcher', weight = 0): void {
    const outcome = side === 'watcher' && this.closed ? 'closed' : 'pending'
    this.calls.push({ outcome, side, weight })
    this.settle()
  }

  tick(): void {
    this.now += HALF
    this.settle()
  }

  interrupt(call: Call | undefined): void {
    if (call?.outcome !== 'pending') return
    call.outcome = 'interrupted'
    this.reached.add(`interrupted ${call.side}`)
    this.settle()
  }

  close(): void {
    this.closed = true
    for (const call of [...this.pending('producer'), ...this.pending('watcher')]) {
      call.outcome = 'closed'
      this.reached.add(`closed ${call.side}`)
    }
    this.settle()
  }
}

const offers = record({
  kind: constantFrom('enqueue' as const),
  group: constantFrom('a', 'b', 'c'),
  weight: constantFrom(1, 1, 2, 3, 5),
  rank: nat(4),
  lifetime: constantFrom(1, 2, 4, 8),
  delay: nat(2),
  overflow: constantFrom<Job['overflow'][]>('wait', 'wait', 'reject', 'evict'),
})
const actions = array(
  oneof(
    { weight: 8, arbitrary: offers },
    { weight: 4, arbitrary: record({ kind: constantFrom('dequeue' as const) }) },
    { weight: 3, arbitrary: record({ kind: constantFrom('tick' as const) }) },
    { weight: 2, arbitrary: record({ kind: constantFrom('watch' as const), weight: nat(4) }) },
    {
      weight: 2,
      arbitrary: record({
        kind: constantFrom('abort' as const),
        waiting: constantFrom(true, false),
        index: nat(20),
      }),
    },
  ),
  { minLength: 5, maxLength: 50, size: 'max' },
)

/** Thrown for each event. Creating one each time would take longer than the rest of the test. */
const ignored = new Error('ignored')

const outcomeOf = (error: unknown) => {
  if (error === 'stopped') return 'interrupted'
  if (QueueFullError.is(error)) return 'full'
  return ClosedError.is(error) ? 'closed' : String(error)
}

const priority = ({ rank }: Job) => rank
const fairBy = ({ group }: Job) => group
const share = ({ group }: Job) => shareOf(group)

it.each<[string, Features, Pick<QueueOptions<Job>, 'order' | 'overflow'>]>([
  [
    'aging priorities that evict the lowest',
    { grouped: false, scheduled: false },
    { order: { priority, ageByOneEvery: '1s' }, overflow: 'evict-lowest' },
  ],
  [
    'aging within groups and a function that evicts',
    { grouped: true, scheduled: false },
    { order: { fairBy, share, priority, ageByOneEvery: '1s' }, overflow: decide },
  ],
  [
    'a scheduler within groups and a function that evicts',
    { grouped: true, scheduled: true },
    { order: { fairBy, share, schedule: ripest }, overflow: decide },
  ],
])('%s compose with lifetimes, watermarks and interruption', async (_name, features, options) => {
  const reached = new Set<string>()
  await assert(
    property(actions, async (steps) => {
      const clock = createVirtualClock()
      const rules = new Rules(features)
      const discards: string[] = []
      const events: QueueEvent['type'][] = []
      const queue = new Queue<Job>({
        capacity: CAPACITY,
        weight: ({ weight }) => weight,
        watermarks: MARKS,
        ...(features.grouped && { waiters: { producers: 50 } }),
        ...options,
        time: clock,
        onDiscard: ({ id }, reason) => discards.push(`${id} ${reason}`),
        onEvent: ({ type }) => {
          events.push(type)
          throw ignored
        },
      })
      const controllers: AbortController[] = []
      const settled: Promise<string>[] = []
      const follow = (start: (signal: AbortSignal) => Promise<string>) => {
        const controller = new AbortController()
        controllers.push(controller)
        settled.push(start(controller.signal).catch(outcomeOf))
      }
      const dequeue = () => {
        follow((signal) => queue.dequeue({ signal }).then(({ value }) => `item ${value.id}`))
        rules.wait('consumer')
      }
      const check = () => {
        const { length } = rules.buffer
        if (length > CAPACITY.count || rules.weight > CAPACITY.weight) throw new Error('Too full')
        expect({ ...queue.snapshot(), discarded: discards.length }).toEqual({
          buffered: length,
          bufferedWeight: rules.weight,
          waitingProducers: rules.pending('producer').length,
          waitingConsumers: rules.pending('consumer').length,
          waitingForReadiness: rules.pending('watcher').length,
          intakePaused: rules.paused,
          activeGroups: rules.groups,
          closed: rules.closed,
          failed: false,
          discarded: rules.discards.length,
        })
      }
      for (const [id, step] of steps.entries()) {
        if (step.kind === 'enqueue') {
          const { kind: _kind, ...offer } = step
          const job = { ...offer, id }
          const item = { lifetime: seconds(job.lifetime) }
          follow((signal) => queue.enqueue(job, { signal, item }).then(({ kind }) => kind))
          rules.enqueue(job)
        } else if (step.kind === 'dequeue') dequeue()
        else if (step.kind === 'watch') {
          const weight = step.weight + 1
          follow((signal) => queue.whenReady({ weight, signal }).then(() => 'ready'))
          rules.wait('watcher', weight)
        } else if (step.kind === 'tick') {
          // Jobs are ready between the instants at which they expire.
          for (let half = 0; half < 2; half++) {
            clock.advanceBy(seconds(HALF))
            rules.tick()
          }
        } else {
          // Interrupting a call that has settled must change nothing, so half of these may hit one.
          const calls = step.waiting
            ? rules.calls.filter(({ outcome }) => outcome === 'pending')
            : rules.calls
          const call = calls[step.index % calls.length]
          if (call) controllers[rules.calls.indexOf(call)]?.abort('stopped')
          rules.interrupt(call)
        }
        check()
      }
      queue.close()
      rules.close()
      check()
      // Nothing is held back anymore, so consumers receive whatever is left.
      while (rules.buffer.length > 0) {
        dequeue()
        check()
      }
      expect(rules.calls.filter(({ outcome }) => outcome === 'pending')).toEqual([])
      expect(clock.pendingTimerCount).toBe(0)
      expect(discards).toEqual(rules.discards)
      const outcomes = await Promise.all(settled)
      expect(outcomes).toEqual(rules.calls.map(({ outcome }) => outcome))
      const count = (type: QueueEvent['type']) => events.filter((each) => each === type).length
      const counted = (outcome: string) =>
        outcomes.filter((each) => each.startsWith(outcome)).length
      // Every value that the queue took responsibility for left it once.
      expect(count('item.enqueued')).toBe(counted('accepted'))
      expect(count('item.dequeued')).toBe(counted('item'))
      expect(count('item.expired') + count('item.discarded')).toBe(discards.length)
      expect(counted('item') + discards.length).toBe(counted('accepted') + counted('discarded'))
      expect(events.filter((type) => type.startsWith('intake'))).toEqual(rules.turns)
      for (const each of [...rules.reached, ...rules.turns]) reached.add(each)
      for (const each of discards) reached.add(each.split(' ')[1] ?? '')
    }),
    { numRuns: 100 },
  )
  const { grouped, scheduled } = features
  expect([...reached].toSorted()).toEqual(
    [
      'aged past a higher rank',
      'closed watcher',
      'delivered after closing',
      'evicted several',
      'expired',
      'intake.paused',
      'intake.resumed',
      'interrupted consumer',
      'interrupted watcher',
      'overflow',
      ...(grouped ? ['closed producer', 'interrupted producer'] : []),
      ...(scheduled ? ['held back'] : []),
    ].toSorted(),
  )
})
