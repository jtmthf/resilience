import { array, assert, constantFrom, nat, oneof, property, record } from 'fast-check'
import { createVirtualClock } from '@resiliencejs/time/testing'
import { expect, it } from '@fixture/test-runner'
import type { FairOrder, QueueScheduler } from '../src/index.js'
import { byGroup, fairQueue, priority, type Job } from './fair-queue.js'

const shares: Readonly<Record<string, number>> = { a: 1, b: 2, c: 5 }
const MAX_WEIGHT = 7
const share = ({ group }: Job) => shares[group]
const shareOf = (group: string) => shares[group] ?? 1

const jobs = record({
  type: constantFrom('add' as const),
  group: constantFrom('a', 'b', 'c'),
  weight: nat(MAX_WEIGHT - 1).map((weight) => weight + 1),
  // With a scheduler, those below zero are held back.
  rank: constantFrom(-1, 0, 0, 1),
})
const actions = array(
  oneof(
    { weight: 3, arbitrary: jobs },
    { weight: 2, arbitrary: record({ type: constantFrom('take' as const) }) },
  ),
  { maxLength: 80 },
)

interface Turn {
  readonly group: string
  readonly jobs: Job[]
  credit: number
}

/** Deficit round robin with lists, one turn at a time. */
class Rounds {
  readonly #holds: boolean
  readonly #capacity: number
  #arrived: Job[] = []
  #ring: Turn[] = []
  #inTurn = false
  /** Whether any group was held back with part of its turn left. */
  lostTurn = false

  constructor({ holds, capacity }: { holds: boolean; capacity: number }) {
    this.#holds = holds
    this.#capacity = capacity
  }

  get groups(): number {
    return this.#ring.length
  }

  add(job: Job): void {
    const turn = this.#ring.find(({ group }) => group === job.group)
    if (turn === undefined) this.#ring.push({ group: job.group, jobs: [job], credit: 0 })
    else turn.jobs.push(job)
    this.#arrived.push(job)
    const [oldest] = this.#arrived
    if (this.#arrived.length > this.#capacity && oldest !== undefined) this.#remove(oldest)
  }

  take(): Job | undefined {
    if (!this.#ring.some((turn) => this.#next(turn) !== undefined)) return undefined
    for (;;) {
      const [turn] = this.#ring
      if (turn === undefined) return undefined
      const next = this.#next(turn)
      if (next !== undefined && !this.#inTurn) {
        turn.credit += shareOf(turn.group)
        this.#inTurn = true
      }
      if (next?.weight !== undefined && next.weight <= turn.credit) {
        turn.credit -= next.weight
        this.#remove(next)
        return next
      }
      // What is left of a turn is lost if the group was held back in it.
      if (next === undefined && this.#inTurn) {
        if (turn.credit > 0) this.lostTurn = true
        turn.credit = 0
      }
      this.#ring = [...this.#ring.slice(1), turn]
      this.#inTurn = false
    }
  }

  #next({ jobs: own }: Turn): Job | undefined {
    const [best] = own.toSorted((left, right) => (right.rank ?? 0) - (left.rank ?? 0))
    return this.#holds && (best?.rank ?? 0) < 0 ? undefined : best
  }

  #remove(job: Job): void {
    this.#arrived = this.#arrived.filter((other) => other !== job)
    const turn = this.#ring.find(({ group }) => group === job.group)
    if (turn === undefined) return
    turn.jobs.splice(turn.jobs.indexOf(job), 1)
    if (turn.jobs.length > 0) return
    if (this.#ring[0] === turn) this.#inTurn = false
    this.#ring = this.#ring.filter((other) => other !== turn)
  }
}

const highestReady: QueueScheduler<Job> = ({ eligible }) => {
  const [entry] = eligible.toSorted(
    (left, right) => (right.value.rank ?? 0) - (left.value.rank ?? 0),
  )
  return entry === undefined || (entry.value.rank ?? 0) < 0
    ? { kind: 'wait' }
    : { kind: 'select', entry }
}

it.each<[string, FairOrder<Job>]>([
  ['priority', { fairBy: byGroup, share, priority }],
  ['a scheduler', { fairBy: byGroup, share, schedule: highestReady }],
])('a fair queue with %s agrees with turns taken one by one', async (_name, order) => {
  const reached = new Set<string>()
  await assert(
    property(actions, constantFrom(3, 10), (steps, capacity) => {
      const time = createVirtualClock()
      const options = { time, capacity: { count: capacity }, overflow: 'evict-oldest' as const }
      const queue = fairQueue(order, options)
      const rounds = new Rounds({ holds: order.schedule !== undefined, capacity })
      for (const [index, step] of steps.entries()) {
        if (step.type === 'add') {
          const added = { ...step, name: `${index}` }
          if (queue.snapshot().buffered === capacity) reached.add('eviction')
          queue.tryEnqueue(added)
          rounds.add(added)
        } else {
          const expected = rounds.take()
          const taken = queue.tryDequeue()
          expect(taken).toEqual(
            expected === undefined ? { kind: 'empty' } : { kind: 'item', value: expected },
          )
          if (expected === undefined && rounds.groups > 0) reached.add('held back')
          if ((expected?.weight ?? 0) > MAX_WEIGHT - 2) reached.add('heavy')
        }
        expect(queue.snapshot().activeGroups).toBe(rounds.groups)
      }
      if (rounds.lostTurn) reached.add('lost turn')
    }),
    { numRuns: 500 },
  )
  expect([...reached].toSorted()).toEqual(
    order.schedule === undefined
      ? ['eviction', 'heavy']
      : ['eviction', 'heavy', 'held back', 'lost turn'],
  )
})

it('two groups that have values throughout any period receive weight in proportion to their shares', async () => {
  const weights = array(nat(MAX_WEIGHT - 1), { minLength: 40, maxLength: 40 })
  await assert(
    property(weights, weights, constantFrom('a', 'b'), (ofOther, ofC, other) => {
      const queue = fairQueue({ fairBy: byGroup, share })
      const left: Record<string, number> = { [other]: 40, c: 40 }
      for (const [index, weight] of ofOther.entries()) {
        queue.tryEnqueue({ group: other, name: 'job', weight: weight + 1 })
        queue.tryEnqueue({ group: 'c', name: 'job', weight: (ofC[index] ?? 0) + 1 })
      }
      // How far ahead c is, in units of weight times both shares, since the start.
      const leads = [0]
      for (;;) {
        const next = queue.tryDequeue()
        if (next.kind !== 'item') throw new Error('Expected a value')
        const { group, weight = 1 } = next.value
        const gain = group === 'c' ? weight * shareOf(other) : -weight * shareOf('c')
        leads.push((leads.at(-1) ?? 0) + gain)
        left[group] = (left[group] ?? 0) - 1
        if (left[group] === 0) break
      }
      // One turn, and less than the heaviest value that each can have saved up for.
      const bound =
        shareOf(other) * shareOf('c') + (MAX_WEIGHT - 1) * (shareOf(other) + shareOf('c'))
      expect(Math.max(...leads) - Math.min(...leads)).toBeLessThanOrEqual(bound)
    }),
  )
})
