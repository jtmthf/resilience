import { Duration } from '@resiliencejs/time'
import { createVirtualClock } from '@resiliencejs/time/testing'
import { describe, expect, it } from '@fixture/test-runner'
import {
  Queue,
  type DiscardReason,
  type QueueEvent,
  type QueueOptions,
  type QueueOrder,
} from '../src/index.js'
import { lateScope } from './late-clock.js'

const accepted = { kind: 'accepted' }
const discarded = { kind: 'discarded' }
const empty = { kind: 'empty' }

interface Job {
  readonly name: string
  readonly rank: number
  readonly weight?: number
}

const job = (name: string, rank: number): Job => ({ name, rank })
const byRank: QueueOrder<Job> = { priority: ({ rank }) => rank }

/** A queue that evicts the lowest priorities, filled with these jobs. */
function evictingQueue(jobs: readonly Job[], options: QueueOptions<Job> = {}) {
  const lost: string[] = []
  const reasons = new Set<DiscardReason>()
  const queue = new Queue<Job>({
    capacity: { count: 3 },
    weight: ({ weight = 1 }) => weight,
    order: byRank,
    overflow: 'evict-lowest',
    onDiscard: ({ name }, reason) => {
      lost.push(name)
      reasons.add(reason)
    },
    ...options,
  })
  for (const each of jobs) expect(queue.tryEnqueue(each)).toEqual(accepted)
  const drain = () => {
    const names: string[] = []
    for (let next = queue.tryDequeue(); next.kind === 'item'; next = queue.tryDequeue()) {
      names.push(next.value.name)
    }
    return names
  }
  return { queue, lost, reasons, drain }
}

describe('a full queue that evicts its lowest priorities', () => {
  it('replaces the lowest with a value that has a higher one', async () => {
    const { queue, lost, reasons, drain } = evictingQueue([
      job('high', 5),
      job('low', 1),
      job('mid', 3),
    ])
    expect(queue.tryEnqueue(job('urgent', 9))).toEqual(accepted)
    expect(lost).toEqual(['low'])
    expect(await queue.enqueue(job('higher', 4))).toEqual(accepted)
    expect(lost).toEqual(['low', 'mid'])
    expect([...reasons]).toEqual(['overflow'])
    expect(drain()).toEqual(['urgent', 'high', 'higher'])
  })

  it('discards the incoming value if nothing ranks lower, so that earlier ones win ties', async () => {
    const { queue, lost, drain } = evictingQueue([job('a', 1), job('b', 1), job('c', 2)])
    expect(queue.tryEnqueue(job('tied', 1))).toEqual(discarded)
    expect(await queue.enqueue(job('lower', 0))).toEqual(discarded)
    expect(lost).toEqual(['tied', 'lower'])
    expect(drain()).toEqual(['c', 'a', 'b'])
  })

  it('evicts the newest of those that rank lowest', () => {
    const { queue, lost, drain } = evictingQueue([job('a', 1), job('b', 1), job('c', 2)])
    queue.tryEnqueue(job('urgent', 3))
    expect(lost).toEqual(['b'])
    expect(drain()).toEqual(['urgent', 'c', 'a'])
  })

  const heavy = { capacity: { count: 5, weight: 10 } }

  it('evicts as many as the weight takes together, and recovers them oldest first', () => {
    const events: QueueEvent[] = []
    const { queue, lost, drain } = evictingQueue(
      [
        { name: 'mid', rank: 2, weight: 2 },
        { name: 'top', rank: 9, weight: 3 },
        { name: 'low', rank: 0, weight: 2 },
        { name: 'lower', rank: -1, weight: 3 },
      ],
      {
        ...heavy,
        onDiscard: ({ name }) => {
          // The incoming value has taken their place by the time that any is handled.
          expect(queue.snapshot()).toMatchObject({ buffered: 3, bufferedWeight: 10 })
          lost.push(name)
        },
        onEvent: (event) => {
          events.push(event)
          throw new Error('observer failed')
        },
      },
    )
    events.length = 0
    // Without the last three units of weight, it needs another two.
    expect(queue.tryEnqueue({ name: 'urgent', rank: 5, weight: 5 })).toEqual(accepted)
    expect(lost).toEqual(['low', 'lower'])
    expect(events.map(({ type, buffered }) => [type, buffered])).toEqual([
      ['item.enqueued', 3],
      ['item.discarded', 3],
      ['item.discarded', 3],
    ])
    expect(drain()).toEqual(['top', 'urgent', 'mid'])
  })

  it('evicts nothing if the lower priorities would not make enough room', () => {
    const { queue, lost, drain } = evictingQueue(
      [
        { name: 'low', rank: 0, weight: 2 },
        { name: 'top', rank: 9, weight: 6 },
        { name: 'lower', rank: -1, weight: 2 },
      ],
      heavy,
    )
    const before = queue.snapshot()
    expect(queue.tryEnqueue({ name: 'urgent', rank: 5, weight: 5 })).toEqual(discarded)
    expect(queue.snapshot()).toEqual(before)
    expect(lost).toEqual(['urgent'])
    // Exactly what the lower ones weigh is enough.
    expect(queue.tryEnqueue({ name: 'lighter', rank: 5, weight: 4 })).toEqual(accepted)
    expect(lost).toEqual(['urgent', 'low', 'lower'])
    expect(drain()).toEqual(['top', 'lighter'])
  })

  it('evicts one value if only the count is full', () => {
    const { queue, lost } = evictingQueue([job('a', 0), job('b', 0), job('c', 0)], {
      capacity: { count: 3, weight: 10 },
    })
    expect(queue.tryEnqueue(job('urgent', 1))).toEqual(accepted)
    expect(lost).toEqual(['c'])
  })

  it('leaves everything as it was if the priority of the incoming value is invalid', async () => {
    const { queue, lost, drain } = evictingQueue([job('a', 1), job('b', 2), job('c', 3)])
    expect(() => queue.tryEnqueue(job('bad', Number.NaN))).toThrow(RangeError)
    await expect(queue.enqueue(job('bad', Infinity))).rejects.toBeInstanceOf(RangeError)
    expect(lost).toEqual([])
    expect(drain()).toEqual(['c', 'b', 'a'])
  })

  it('leaves the value with a producer that was interrupted before', async () => {
    const { queue, lost } = evictingQueue([job('a', 1), job('b', 1), job('c', 1)])
    const urgent = queue.enqueue(job('urgent', 9), { signal: AbortSignal.abort('stopped') })
    await expect(urgent).rejects.toBe('stopped')
    queue.close()
    await expect(queue.enqueue(job('late', 9))).rejects.toThrow('closed')
    expect(lost).toEqual([])
  })

  it('goes by age as well as priority', () => {
    const clock = createVirtualClock()
    const { queue, lost, drain } = evictingQueue([job('old', 0)], {
      capacity: { count: 2 },
      order: { ...byRank, ageByOneEvery: '1s' },
      time: clock,
    })
    clock.advanceBy(Duration.seconds(5))
    queue.tryEnqueue(job('recent', 4))
    // The old value is worth 5 by now.
    expect(queue.tryEnqueue(job('lower', 4))).toEqual(discarded)
    expect(queue.tryEnqueue(job('tied', 5))).toEqual(accepted)
    expect(lost).toEqual(['lower', 'recent'])
    expect(queue.tryEnqueue(job('urgent', 6))).toEqual(accepted)
    expect(lost).toEqual(['lower', 'recent', 'tied'])
    expect(drain()).toEqual(['urgent', 'old'])
  })

  it('agrees with a sort for thousands of values of different weights', () => {
    const { queue, lost, drain } = evictingQueue([], { capacity: { weight: 3_000 } })
    let kept: Job[] = []
    const expectedlyLost: string[] = []
    for (let index = 0; index < 5_000; index++) {
      const incoming = { name: `${index}`, rank: (index * 7_919) % 101, weight: 1 + (index % 4) }
      queue.tryEnqueue(incoming)
      const sorted = [...kept, incoming].toSorted((left, right) => right.rank - left.rank)
      const position = sorted.indexOf(incoming)
      let total = sorted.reduce((sum, { weight = 1 }) => sum + weight, 0)
      let left = sorted.length
      while (total > 3_000 && left > position) total -= sorted[--left]?.weight ?? 1
      const victims = left > position ? sorted.slice(left) : [incoming]
      expectedlyLost.push(
        ...victims.map(({ name }) => name).toSorted((one, other) => Number(one) - Number(other)),
      )
      kept = sorted.filter((each) => !victims.includes(each))
    }
    expect(lost).toEqual(expectedlyLost)
    expect(drain()).toEqual(kept.map(({ name }) => name))
  })
})

describe('an eviction of the lowest priority during a delivery', () => {
  it('never delivers a value that was evicted while the clock of its consumer was read', async () => {
    let onRead = () => {}
    const { scope } = lateScope(() => onRead())
    const { queue, lost } = evictingQueue([], { capacity: { count: 1 } })
    const waiting = queue.dequeue({ scope })
    onRead = () => {
      onRead = () => {}
      expect(queue.tryEnqueue(job('urgent', 1))).toEqual(accepted)
      expect(queue.tryEnqueue(job('late', 1))).toEqual(discarded)
    }
    queue.tryEnqueue(job('usual', 0))
    expect(await waiting).toMatchObject({ kind: 'item', value: { name: 'urgent' } })
    expect(lost).toEqual(['usual', 'late'])
    expect(queue.tryDequeue()).toEqual(empty)
  })

  it('keeps the value for the next consumer if the first is interrupted', async () => {
    const { scope, expire } = lateScope()
    const { queue, lost } = evictingQueue([], { capacity: { count: 1 } })
    const late = queue.dequeue({ scope })
    const next = queue.dequeue()
    scope.signal.addEventListener('abort', () => void queue.tryEnqueue(job('urgent', 1)))
    expire()
    queue.tryEnqueue(job('usual', 0))
    await expect(late).rejects.toBe(scope.signal.reason)
    expect(await next).toMatchObject({ value: { name: 'urgent' } })
    expect(lost).toEqual(['usual'])
  })
})

describe('the evict-lowest option', () => {
  it('needs priorities to compare', () => {
    const capacity = { count: 1 }
    const overflow = 'evict-lowest'
    const compare = () => 0
    expect(() => new Queue<Job>({ capacity, overflow })).toThrow(TypeError)
    expect(() => new Queue<Job>({ capacity, overflow, order: { compare } })).toThrow(TypeError)
    const both = { ...byRank, compare } as QueueOrder<Job>
    expect(() => new Queue<Job>({ capacity, overflow, order: both })).toThrow(TypeError)
  })

  it('needs a capacity that holds values, and lets no producer wait', () => {
    const options = { order: byRank, overflow: 'evict-lowest' } as const
    expect(() => new Queue<Job>(options)).toThrow(TypeError)
    expect(() => new Queue<Job>({ ...options, capacity: { count: 0 } })).toThrow(TypeError)
    const waiters = { producers: 1 }
    expect(() => new Queue<Job>({ ...options, capacity: { count: 1 }, waiters })).toThrow(TypeError)
    expect(new Queue<Job>({ ...options, capacity: { weight: 1 } }).closed).toBe(false)
  })
})
