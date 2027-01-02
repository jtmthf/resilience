import { array, assert, constantFrom, nat, oneof, property, record } from 'fast-check'
import { createVirtualClock } from '@resiliencejs/time/testing'
import { expect, it } from '@fixture/test-runner'
import type { FairOrder, QueueScheduler } from '../src/index.js'
import { byGroup, fairQueue, priority, type Job } from './fair-queue.js'
import { Rounds } from './rounds.js'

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

const highest = (values: readonly Job[]): Job | undefined =>
  values.toSorted((left, right) => (right.rank ?? 0) - (left.rank ?? 0))[0]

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
      const rounds = new Rounds<Job>({
        groupOf: byGroup,
        shareOf,
        weigh: ({ weight = 1 }) => weight,
        next: (values) => {
          const best = highest(values)
          return order.schedule !== undefined && (best?.rank ?? 0) < 0 ? undefined : best
        },
      })
      let arrived: Job[] = []
      for (const [index, step] of steps.entries()) {
        if (step.type === 'add') {
          const added = { ...step, name: `${index}` }
          queue.tryEnqueue(added)
          rounds.add(added)
          arrived.push(added)
          const [oldest] = arrived
          if (arrived.length > capacity && oldest !== undefined) {
            reached.add('eviction')
            arrived.shift()
            rounds.remove(oldest)
          }
        } else {
          const expected = rounds.take()
          arrived = arrived.filter((each) => each !== expected)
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
