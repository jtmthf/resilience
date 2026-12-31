import { Duration } from '@resiliencejs/time'
import { createVirtualClock } from '@resiliencejs/time/testing'
import { describe, expect, it } from '@fixture/test-runner'
import { Queue, type QueueOptions, type QueueOrder } from '../src/index.js'
import { add, byGroup, fairQueue, job, jobs, priority, take, type Job } from './fair-queue.js'

describe('a fair queue', () => {
  it('lets groups take turns and serves each in arrival order', () => {
    const queue = fairQueue()
    add(queue, 'a1 a2 a3 a4 b1 b2 c1')
    expect(take(queue)).toBe('a1 b1 c1 a2 b2 a3 a4')
  })

  it('delivers in proportion to the shares', () => {
    const queue = fairQueue({
      fairBy: byGroup,
      share: ({ group }) => (group === 'a' ? 2 : undefined),
    })
    add(queue, 'a1 a2 a3 a4 a5 b1 b2 b3')
    expect(take(queue)).toBe('a1 a2 b1 a3 a4 b2 a5 b3')
  })

  it('counts weight rather than values', () => {
    const queue = fairQueue()
    add(queue, jobs('a1 a2', { weight: 3 }))
    add(queue, 'b1 b2 b3 b4 b5 b6 b7')
    // Every three values of b weigh as much as one of a.
    expect(take(queue)).toBe('b1 b2 a1 b3 b4 b5 a2 b6 b7')
  })

  it('saves up for values that weigh more than a turn is worth', () => {
    const queue = fairQueue()
    const heaviest = Number.MAX_SAFE_INTEGER
    queue.tryEnqueue(job('a1', { weight: heaviest }))
    queue.tryEnqueue(job('b1', { weight: heaviest - 1 }))
    queue.tryEnqueue(job('b2', { weight: 2 }))
    expect(take(queue)).toBe('b1 a1 b2')
  })

  it('starts a group that had no values without credit and behind the others', () => {
    const queue = fairQueue({ fairBy: byGroup, share: () => 5 })
    add(queue, 'a1 b1 b2 b3 b4 b5 b6')
    expect(take(queue, 2)).toBe('a1 b1')
    add(queue, 'a2 a3 a4 a5 a6 a7')
    // The four that a could still have delivered are lost.
    expect(take(queue)).toBe('b2 b3 b4 b5 a2 a3 a4 a5 a6 b6 a7')
  })

  it('forgets groups without values, and asks for a share again when they return', () => {
    const asked: string[] = []
    const queue = fairQueue({
      fairBy: byGroup,
      share: ({ name }) => {
        asked.push(name)
        return 1
      },
    })
    for (let round = 0; round < 3; round++) {
      add(queue, 'a1 a2 b1')
      expect(queue.snapshot().activeGroups).toBe(2)
      expect(take(queue, 2)).toBe('a1 b1')
      expect(queue.snapshot().activeGroups).toBe(1)
      take(queue)
      expect(queue.snapshot().activeGroups).toBe(0)
    }
    expect(asked).toEqual(['a1', 'b1', 'a1', 'b1', 'a1', 'b1'])
  })

  it('tells groups apart as a Map does', () => {
    const [one, other] = [{}, {}]
    const queue = new Queue<unknown>({ order: { fairBy: (value) => value } })
    for (const key of [one, other, one, undefined, null, Number.NaN, Number.NaN, 0, -0, '0']) {
      queue.tryEnqueue(key)
    }
    expect(queue.snapshot().activeGroups).toBe(7)
  })

  it('reports the active groups with each transition and survives observers that throw', () => {
    const seen: string[] = []
    const queue = fairQueue(undefined, {
      onEvent: ({ type, activeGroups }) => {
        seen.push(`${type} ${activeGroups}`)
        throw new Error('observer')
      },
    })
    add(queue, 'a1 a2 b1')
    expect(take(queue)).toBe('a1 b1 a2')
    expect(seen).toEqual([
      'item.enqueued 1',
      'item.enqueued 1',
      'item.enqueued 2',
      'item.dequeued 2',
      'item.dequeued 1',
      'item.dequeued 0',
    ])
  })
})

describe('the values of one group', () => {
  it('leave by priority, whatever those of others are', () => {
    const queue = fairQueue({ fairBy: byGroup, priority })
    add(queue, jobs('a1 a2', { rank: 1 }))
    add(queue, jobs('a3', { rank: 2 }))
    add(queue, jobs('b1 b2', { rank: 100 }))
    expect(take(queue)).toBe('a3 b1 a1 b2 a2')
  })

  it('leave as a comparator decides, which never sees two groups', () => {
    const queue = fairQueue({
      fairBy: byGroup,
      compare: (left, right) => {
        if (left.group !== right.group) throw new Error('Compared two groups')
        return left.name < right.name ? 1 : -1
      },
    })
    add(queue, 'a1 b1 a2 b2')
    expect(take(queue)).toBe('a2 b2 a1 b1')
  })

  it('gain priority as they wait', () => {
    const time = createVirtualClock()
    const queue = fairQueue({ fairBy: byGroup, priority, ageByOneEvery: '1s' }, { time })
    add(queue, 'a1')
    time.advanceBy(Duration.seconds(2))
    add(queue, jobs('a2', { rank: 1 }))
    add(queue, jobs('a3', { rank: 3 }))
    add(queue, jobs('b1', { rank: 9 }))
    expect(take(queue)).toBe('a3 b1 a1 a2')
  })

  it('can weigh more than those they overtake', () => {
    const queue = fairQueue({ fairBy: byGroup, priority })
    add(queue, 'a1 a2 b1 b2 b3 b4')
    expect(take(queue, 2)).toBe('a1 b1')
    queue.tryEnqueue(job('a3', { rank: 1, weight: 3 }))
    // Each turn of a is worth one unit, so b has two more meanwhile.
    expect(take(queue)).toBe('b2 b3 a3 b4 a2')
  })
})

describe('a fair queue that changes', () => {
  it('charges nobody for values that are evicted or discarded', () => {
    const queue = fairQueue(undefined, { capacity: { count: 4 }, overflow: 'evict-oldest' })
    add(queue, 'a1 a2 a3 b1 a4 b2')
    expect(queue.snapshot()).toMatchObject({ buffered: 4, activeGroups: 2 })
    expect(take(queue)).toBe('a3 b1 a4 b2')
    add(queue, 'a1 b1')
    queue.dispose()
    expect(queue.snapshot()).toMatchObject({ buffered: 0, activeGroups: 0 })
  })

  it('ends the turn of a group whose last value is evicted', () => {
    const queue = fairQueue(
      { fairBy: byGroup, share: () => 2 },
      { capacity: { count: 4 }, overflow: 'evict-oldest' },
    )
    add(queue, 'a1 a2 b1 b2')
    expect(take(queue, 1)).toBe('a1')
    add(queue, 'c1 c2 a3')
    expect(take(queue)).toBe('b2 c1 c2 a3')
  })

  it.each(['fairBy', 'share', 'priority'] as const)('is unaffected if %s fails', async (name) => {
    const failure = new Error(name)
    const fail = (value: Job, part: string) => {
      if (part === name && value.name === 'c1') throw failure
    }
    const queue = fairQueue({
      fairBy: (value) => {
        fail(value, 'fairBy')
        return value.group
      },
      share: (value) => {
        fail(value, 'share')
        return 1
      },
      priority: (value) => {
        fail(value, 'priority')
        return 0
      },
    })
    add(queue, 'a1 a2 b1')
    expect(() => queue.tryEnqueue(job('c1'))).toThrow(failure)
    await expect(queue.enqueue(job('c1'))).rejects.toBe(failure)
    expect(queue.snapshot()).toMatchObject({ buffered: 3, activeGroups: 2 })
    expect(take(queue)).toBe('a1 b1 a2')
  })

  it.each([0, -1, 1.5, Number.NaN, Infinity, 2 ** 53])('refuses a share of %s', (invalid) => {
    const queue = fairQueue({ fairBy: byGroup, share: () => invalid })
    expect(() => queue.tryEnqueue(job('a1'))).toThrow(RangeError)
    expect(queue.snapshot()).toMatchObject({ buffered: 0, activeGroups: 0 })
  })

  it('refuses a group that is not known yet', () => {
    const queue = fairQueue({ fairBy: ({ group }) => Promise.resolve(group) })
    expect(() => queue.tryEnqueue(job('a1'))).toThrow(TypeError)
    expect(queue.snapshot()).toMatchObject({ buffered: 0, activeGroups: 0 })
  })

  it('cannot be used by its own functions', () => {
    const queue: Queue<Job> = fairQueue({
      fairBy: ({ group }) => {
        queue.tryDequeue()
        return group
      },
    })
    expect(() => queue.tryEnqueue(job('a1'))).toThrow('cannot be used')
  })

  it('serves waiting consumers, and the rest once it is closed', async () => {
    const queue = fairQueue()
    const first = queue.dequeue()
    add(queue, 'a1 a2 b1')
    expect((await first).value.name).toBe('a1')
    queue.close()
    const rest: string[] = []
    for await (const { name } of queue) rest.push(name)
    expect(rest).toEqual(['a2', 'b1'])
  })

  it('places the value of a waiting producer in its group once it is accepted', async () => {
    const queue = fairQueue(undefined, { capacity: { count: 2 } })
    add(queue, 'a1 a2')
    const waiting = queue.enqueue(job('b1'))
    expect(queue.snapshot()).toMatchObject({ waitingProducers: 1, activeGroups: 1 })
    expect(take(queue, 1)).toBe('a1')
    await waiting
    expect(take(queue)).toBe('b1 a2')
  })

  it('forgets the group of a producer that is interrupted while its value is placed', async () => {
    const controller = new AbortController()
    const queue = fairQueue(
      {
        fairBy: ({ group }) => {
          if (group === 'b') controller.abort()
          return group
        },
      },
      { capacity: { count: 1 } },
    )
    add(queue, 'a1')
    const waiting = queue.enqueue(job('b1'), { signal: controller.signal })
    expect(take(queue)).toBe('a1')
    await expect(waiting).rejects.toBe(controller.signal.reason)
    expect(queue.snapshot()).toMatchObject({ buffered: 0, activeGroups: 0 })
  })

  const invalid = (order: object, options: QueueOptions<Job> = {}): QueueOptions<Job> => ({
    ...options,
    order: order as QueueOrder<Job>,
  })
  it.each<[string, QueueOptions<Job>]>([
    ['order.share has no effect', invalid({ share: () => 1, priority })],
    ['order.fairBy', invalid({ fairBy: 'group' })],
    ['order.share', invalid({ fairBy: byGroup, share: 2 })],
    ['order.ageByOneEvery', invalid({ fairBy: byGroup, ageByOneEvery: '1s' })],
    [
      'different groups',
      invalid({ fairBy: byGroup, priority }, { capacity: { count: 1 }, overflow: 'evict-lowest' }),
    ],
    [
      'order has no effect',
      invalid({ fairBy: byGroup }, { capacity: { count: 0 }, waiters: { producers: 1 } }),
    ],
  ])('refuses options that cannot work: %s', (message, options) => {
    expect(() => new Queue<Job>(options)).toThrow(TypeError)
    expect(() => new Queue<Job>(options)).toThrow(message)
  })
})
