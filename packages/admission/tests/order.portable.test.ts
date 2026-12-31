import { DeadlineExceededError } from '@resiliencejs/cancellation'
import { describe, expect, it } from '@fixture/test-runner'
import {
  Queue,
  type ItemMetadata,
  type QueueComparator,
  type QueueEvent,
  type QueueOptions,
  type QueueOrder,
} from '../src/index.js'
import { lateScope } from './late-clock.js'

const accepted = { kind: 'accepted' }
const failure = new Error('incomparable')

/** A value with a name to tell it from others that rank the same. */
interface Job {
  readonly name: string
  readonly rank?: number | undefined
}

const job = (name: string, rank?: number): Job => ({ name, rank })

/** Takes every value out. */
function drain<T>(queue: Queue<T>): T[] {
  const values: T[] = []
  for (let next = queue.tryDequeue(); next.kind === 'item'; next = queue.tryDequeue()) {
    values.push(next.value)
  }
  return values
}

const ascending = (left: number, right: number) => left - right

/** Smallest numbers first. Comparing 13 with anything fails. */
const superstitious: QueueComparator<number> = (left, right) => {
  if (left === 13 || right === 13) throw failure
  return left - right
}

function numbers(compare: QueueComparator<number>, options: QueueOptions<number> = {}) {
  const discards: number[] = []
  const queue = new Queue<number>({
    order: { compare },
    onDiscard: (value) => discards.push(value),
    ...options,
  })
  return { queue, discards }
}

describe('a queue ordered by priority', () => {
  const byRank: QueueOrder<Job> = { priority: ({ rank }) => rank }

  it('serves larger numbers first and ties in arrival order, with zero as the default', () => {
    const queue = new Queue<Job>({ order: byRank })
    const jobs = [job('a', -1), job('b'), job('c', 2.5), job('d', 0), job('e', 2.5), job('f', -1)]
    for (const each of jobs) queue.tryEnqueue(each)
    expect(drain(queue).map(({ name }) => name)).toEqual(['c', 'e', 'b', 'd', 'a', 'f'])
  })

  it('orders the largest finite numbers', () => {
    const queue = new Queue<number>({ order: { priority: (value) => value } })
    const { MAX_VALUE } = Number
    for (const value of [0, -MAX_VALUE, MAX_VALUE]) queue.tryEnqueue(value)
    expect(drain(queue)).toEqual([MAX_VALUE, 0, -MAX_VALUE])
  })

  it.each<[unknown, typeof TypeError | typeof RangeError]>([
    [Number.NaN, RangeError],
    [Infinity, RangeError],
    [-Infinity, RangeError],
    ['1', TypeError],
    [null, TypeError],
    [Promise.resolve(1), TypeError],
  ])('refuses the priority %s and keeps what it holds', async (invalid, error) => {
    const queue = new Queue<string>({
      order: { priority: (value) => (value === 'bad' ? (invalid as number) : 1) },
    })
    queue.tryEnqueue('a')
    expect(() => queue.tryEnqueue('bad')).toThrow(error)
    await expect(queue.enqueue('bad')).rejects.toBeInstanceOf(error)
    queue.tryEnqueue('b')
    expect(drain(queue)).toEqual(['a', 'b'])
  })

  it('agrees with a stable sort for thousands of values that come and go', () => {
    const queue = new Queue<Job>({ order: byRank })
    let expected: Job[] = []
    const taken: Job[] = []
    const expectedlyTaken: (Job | undefined)[] = []
    for (let index = 0; index < 6_000; index++) {
      // Scattered ranks with many ties.
      const next = job(`${index}`, (index * 7_919) % 101)
      queue.tryEnqueue(next)
      expected.push(next)
      if (index % 1_500 !== 1_499) continue
      expected = expected.toSorted((left, right) => (right.rank ?? 0) - (left.rank ?? 0))
      expectedlyTaken.push(...expected.splice(0, 1_000))
      for (let count = 0; count < 1_000; count++) {
        const result = queue.tryDequeue()
        if (result.kind === 'item') taken.push(result.value)
      }
    }
    expect(taken).toEqual(expectedlyTaken)
    expect(drain(queue)).toEqual(expected)
  })
})

describe('a queue with a comparator', () => {
  it('serves what it puts first, and ties in arrival order', () => {
    const { queue } = numbers((left, right) => Math.floor(left) - Math.floor(right))
    for (const value of [2.1, 1.2, 2.3, 1.4, 0.5]) queue.tryEnqueue(value)
    expect(drain(queue)).toEqual([0.5, 1.2, 1.4, 2.1, 2.3])
  })

  it('passes metadata that cannot be changed and decides alone', () => {
    const seen = new Map<string, ItemMetadata>()
    const queue = new Queue<Job>({
      weight: ({ name }) => name.length,
      order: {
        priority: ({ rank }) => rank,
        // The newest first, whatever the priority.
        // oxlint-disable-next-line max-params -- matches the public signature
        compare: (left, right, leftMetadata, rightMetadata) => {
          seen.set(left.name, leftMetadata)
          seen.set(right.name, rightMetadata)
          return rightMetadata.arrival - leftMetadata.arrival
        },
      },
    })
    for (const each of [job('a', 9), job('bb', -2), job('ccc')]) queue.tryEnqueue(each)
    expect(drain(queue).map(({ name }) => name)).toEqual(['ccc', 'bb', 'a'])
    expect([...seen.values()].map(({ weight, priority }) => `${weight} ${priority}`)).toEqual([
      '2 -2',
      '1 9',
      '3 0',
    ])
    expect([...seen.values()].every((metadata) => Object.isFrozen(metadata))).toBe(true)
  })

  it('compares only to accept a value, never to deliver or discard one', () => {
    let compared = 0
    let prioritized = 0
    const queue = new Queue<number>({
      order: {
        priority: () => ++prioritized,
        compare: (left, right) => {
          compared++
          return left - right
        },
      },
    })
    for (const value of [3, 1, 2, 5, 4]) queue.tryEnqueue(value)
    const whileAccepting = compared
    expect(whileAccepting).toBeGreaterThan(0)
    expect(queue.tryDequeue()).toEqual({ kind: 'item', value: 1 })
    queue.dispose()
    expect(compared).toBe(whileAccepting)
    expect(prioritized).toBe(5)
  })

  it.each<[string, () => unknown, unknown]>([
    [
      'throws',
      () => {
        throw failure
      },
      failure,
    ],
    ['returns NaN', () => Number.NaN, TypeError],
    ['returns nothing', () => undefined, TypeError],
    ['returns a boolean', () => true, TypeError],
    ['returns a promise', () => Promise.resolve(1), TypeError],
  ])('that %s leaves the value with its producer', async (...[, compare, error]) => {
    let broken = false
    const { queue, discards } = numbers(
      (left, right) => (broken ? (compare() as number) : left - right),
      { capacity: { count: 3, weight: 10 }, weight: (value) => value },
    )
    for (const value of [2, 1]) queue.tryEnqueue(value)
    const before = queue.snapshot()
    broken = true
    expect(() => queue.tryEnqueue(3)).toThrow(error)
    const rejected: unknown = await queue.enqueue(3).catch((reason: unknown) => reason)
    if (error === failure) expect(rejected).toBe(failure)
    else expect(rejected).toBeInstanceOf(TypeError)
    expect(queue.snapshot()).toEqual(before)
    broken = false
    expect(queue.tryEnqueue(3)).toEqual(accepted)
    expect(drain(queue)).toEqual([1, 2, 3])
    expect(discards).toEqual([])
  })

  it.each<[string, QueueOptions<number>['overflow']]>([
    ['evict-oldest', 'evict-oldest'],
    ['a function', ({ buffered }) => ({ kind: 'evict', entries: buffered.slice(0, 1) })],
  ])('that fails evicts nothing with %s', async (_name, overflow) => {
    const { queue, discards } = numbers(superstitious, { capacity: { count: 2 }, overflow })
    for (const value of [5, 4]) queue.tryEnqueue(value)
    expect(() => queue.tryEnqueue(13)).toThrow(failure)
    await expect(queue.enqueue(13)).rejects.toBe(failure)
    expect(discards).toEqual([])
    // The oldest value leaves, not the one that comes last.
    expect(queue.tryEnqueue(9)).toEqual(accepted)
    expect(discards).toEqual([5])
    expect(drain(queue)).toEqual([4, 9])
  })

  it('cannot change the queue while it decides, but can read it', async () => {
    const attempts: ((queue: Queue<number>) => unknown)[] = [
      (queue) => queue.tryEnqueue(9),
      (queue) => queue.tryDequeue(),
      (queue) => queue.close(),
      (queue) => queue.dispose(),
      (queue) => queue.enqueue(9),
      (queue) => queue.dequeue(),
      (queue) => queue.items().next(),
    ]
    const nested: Promise<unknown>[] = []
    let refused = 0
    const tryAll = () => {
      for (const attempt of attempts) {
        try {
          const result = attempt(queue)
          if (result instanceof Promise) nested.push(result)
        } catch (error) {
          expect(String(error)).toContain('while its order decides')
          refused++
        }
      }
      expect(queue.snapshot()).toMatchObject({ buffered: 1, closed: false })
    }
    let deciding = false
    const queue: Queue<number> = new Queue<number>({
      order: {
        priority: () => {
          if (deciding) tryAll()
          return 0
        },
        compare: (left, right) => {
          tryAll()
          deciding = false
          return left - right
        },
      },
    })
    queue.tryEnqueue(2)
    deciding = true
    queue.tryEnqueue(1)
    expect(refused).toBe(8)
    expect(nested).toHaveLength(6)
    for (const call of nested) await expect(call).rejects.toThrow('while its order decides')
    expect(drain(queue)).toEqual([1, 2])
  })
})

describe('an ordered queue with producers that wait', () => {
  it('serves producers and consumers in arrival order, whatever the values are', async () => {
    const { queue } = numbers(ascending, { capacity: { count: 1 }, waiters: { producers: 2 } })
    const consumers = [queue.dequeue(), queue.dequeue()]
    queue.tryEnqueue(8)
    queue.tryEnqueue(7)
    expect(await Promise.all(consumers)).toEqual([
      { kind: 'item', value: 8 },
      { kind: 'item', value: 7 },
    ])
    queue.tryEnqueue(6)
    const producers = [queue.enqueue(5), queue.enqueue(4)]
    expect(drain(queue)).toEqual([6, 5, 4])
    expect(await Promise.all(producers)).toEqual([accepted, accepted])
  })

  it('tells only the producer whose value cannot be compared, and serves the next', async () => {
    const events: QueueEvent[] = []
    const { queue, discards } = numbers(superstitious, {
      capacity: { count: 2 },
      onEvent: (event) => {
        events.push(event)
        throw new Error('observer failed')
      },
    })
    for (const value of [1, 2]) queue.tryEnqueue(value)
    const incomparable = queue.enqueue(13)
    const next = queue.enqueue(0)
    events.length = 0
    // The call that makes space succeeds.
    expect(queue.tryDequeue()).toEqual({ kind: 'item', value: 1 })
    await expect(incomparable).rejects.toBe(failure)
    expect(await next).toEqual(accepted)
    expect(events.map(({ type, waitingProducers }) => [type, waitingProducers])).toEqual([
      ['item.dequeued', 2],
      ['producer.failed', 1],
      ['item.enqueued', 0],
    ])
    expect(drain(queue)).toEqual([0, 2])
    expect(discards).toEqual([])
  })

  it('tells a producer whose priority fails once the queue has nothing to compare it with', async () => {
    const queue = new Queue<number>({
      capacity: { count: 1 },
      waiters: { producers: 2 },
      order: {
        priority: (value) => {
          if (value === 13) throw failure
          return value
        },
      },
    })
    queue.tryEnqueue(1)
    const waiting = [queue.enqueue(13), queue.enqueue(2)]
    const outcomes = Promise.allSettled(waiting)
    expect(drain(queue)).toEqual([1, 2])
    expect(await outcomes).toEqual([
      { status: 'rejected', reason: failure },
      { status: 'fulfilled', value: accepted },
    ])
  })

  it('accepts a value whose enqueue is interrupted only while it is ranked without a wait', async () => {
    const controller = new AbortController()
    const queue = new Queue<number>({
      order: {
        priority: (value) => {
          controller.abort('stopped')
          return value
        },
      },
    })
    expect(await queue.enqueue(1, { signal: controller.signal })).toEqual(accepted)
    await expect(queue.enqueue(2, { signal: controller.signal })).rejects.toBe('stopped')
    expect(drain(queue)).toEqual([1])
  })

  it('keeps the value of a producer that comparing it interrupts', async () => {
    const controller = new AbortController()
    let fail = false
    const { queue } = numbers(
      (left, right) => {
        if (left === 7 || right === 7) controller.abort('stopped')
        if (fail) throw failure
        return left - right
      },
      { capacity: { count: 2 } },
    )
    for (const throws of [false, true]) {
      fail = false
      for (const value of [1, 2]) queue.tryEnqueue(value)
      const interrupted = queue.enqueue(7, { signal: controller.signal })
      fail = throws
      expect(queue.tryDequeue()).toEqual({ kind: 'item', value: 1 })
      await expect(interrupted).rejects.toBe('stopped')
      expect(queue.snapshot()).toMatchObject({ buffered: 1, waitingProducers: 0 })
      expect(drain(queue)).toEqual([2])
    }
  })

  it('still reports a deadline that passed before the value could be compared', async () => {
    const { queue } = numbers(superstitious, { capacity: { count: 2 } })
    const { scope, expire } = lateScope()
    for (const value of [1, 2]) queue.tryEnqueue(value)
    const late = queue.enqueue(13, { scope })
    expire()
    queue.tryDequeue()
    await expect(late).rejects.toBeInstanceOf(DeadlineExceededError)
    expect(drain(queue)).toEqual([2])
  })
})

describe('an ordered queue that delivers or ends', () => {
  it('delivers a value that overtakes while the clock of the consumer is read', async () => {
    let onRead = () => {}
    const { scope } = lateScope(() => onRead())
    const { queue } = numbers(ascending)
    const waiting = queue.dequeue({ scope })
    onRead = () => {
      onRead = () => {}
      queue.tryEnqueue(1)
    }
    queue.tryEnqueue(2)
    expect(await waiting).toEqual({ kind: 'item', value: 1 })
    expect(drain(queue)).toEqual([2])
  })

  it('lets a loop finish in order after it closes', async () => {
    const { queue } = numbers(ascending)
    for (const value of [3, 1, 2]) queue.tryEnqueue(value)
    queue.close()
    const values: number[] = []
    for await (const value of queue) values.push(value)
    expect(values).toEqual([1, 2, 3])
  })

  it('discards what is left in arrival order when it is disposed', () => {
    const { queue, discards } = numbers(ascending)
    for (const value of [3, 1, 2]) queue.tryEnqueue(value)
    queue.tryDequeue()
    queue.dispose()
    expect(discards).toEqual([3, 2])
    expect(queue.snapshot()).toMatchObject({ buffered: 0, bufferedWeight: 0 })
  })
})

describe('the order option', () => {
  it.each<[string, unknown]>([
    ['nothing to order by', {}],
    ['a name', 'priority'],
    ['a priority that is no function', { priority: 1 }],
    ['a comparator that is no function', { compare: 'due' }],
  ])('refuses %s', (_name, order) => {
    expect(() => new Queue<number>({ order: order as QueueOrder<number> })).toThrow(TypeError)
  })

  it('refuses a queue that holds no values, because it has nothing to order', () => {
    const options = { capacity: { count: 0 }, waiters: { producers: 1 } }
    expect(() => new Queue<number>({ ...options, order: { compare: ascending } })).toThrow(
      TypeError,
    )
    expect(new Queue<number>({ ...options, order: undefined }).snapshot().buffered).toBe(0)
  })
})
