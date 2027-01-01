import { ClosedError } from '@resiliencejs/sync'
import { Duration, MonotonicInstant } from '@resiliencejs/time'
import { describe, expect, it } from '@fixture/test-runner'
import { Queue, WaitExpiredError, type QueueOptions, type SchedulerView } from '../src/index.js'
import { expiringQueue } from './expiring-queue.js'
import { lateScope } from './late-clock.js'

const accepted = { kind: 'accepted' }
const discarded = { kind: 'discarded' }
const empty = { kind: 'empty' }
const item = (value: string) => ({ kind: 'item', value })
const seconds = (count: number) => Duration.seconds(count)
const lasting = (count: number) => ({ item: { lifetime: seconds(count) } })

describe('an accepted value with a lifetime', () => {
  it('leaves an idle queue when its time has run out', () => {
    const { clock, queue, discards } = expiringQueue()
    expect(queue.tryEnqueue('a', lasting(2))).toEqual(accepted)
    clock.advanceBy(seconds(1))
    expect(queue.snapshot()).toMatchObject({ buffered: 1 })
    clock.advanceBy(seconds(1))
    expect(queue.snapshot()).toMatchObject({ buffered: 0, bufferedWeight: 0 })
    expect(discards).toEqual(['a expired'])
    expect(queue.tryDequeue()).toEqual(empty)
    expect(clock.pendingTimerCount).toBe(0)
  })

  it('can be delivered until then, and is nobody else’s afterwards', async () => {
    const { clock, queue, discards } = expiringQueue()
    await queue.enqueue('a', { item: { lifetime: '2s' } })
    clock.advanceBy(Duration.nanoseconds(1_999_999_999n))
    expect(await queue.dequeue()).toEqual(item('a'))
    expect(clock.pendingTimerCount).toBe(0)
    clock.advanceBy(seconds(5))
    expect(discards).toEqual([])
  })

  it('ends at an absolute deadline if that comes first', () => {
    const { clock, queue, discards } = expiringQueue()
    const deadline = clock.monotonicNow().add(seconds(2))
    queue.tryEnqueue('deadline', { item: { lifetime: seconds(3), deadline } })
    queue.tryEnqueue('lifetime', { item: { lifetime: seconds(1), deadline } })
    queue.tryEnqueue('only', { item: { deadline } })
    clock.advanceBy(seconds(1))
    expect(discards).toEqual(['lifetime expired'])
    clock.advanceBy(seconds(1))
    expect(discards).toEqual(['lifetime expired', 'deadline expired', 'only expired'])
  })

  it('expires in order of time, whatever the order of arrival', () => {
    const { clock, queue, discards } = expiringQueue()
    const lives = [5, 3, 8, 1, 9, 2, 7, 4, 6, 3]
    for (const [index, count] of lives.entries()) {
      queue.tryEnqueue(`${count}#${index}`, lasting(count))
    }
    queue.tryEnqueue('forever')
    // Deliveries take values out of the middle.
    expect(queue.tryDequeue()).toEqual(item('5#0'))
    expect(queue.tryDequeue()).toEqual(item('3#1'))
    for (let now = 1; now <= 9; now++) {
      clock.advanceBy(seconds(1))
      expect(discards.length).toBe([1, 2, 3, 4, 4, 5, 6, 7, 8][now - 1])
    }
    expect(discards.map((each) => each.split('#')[0])).toEqual([
      '1',
      '2',
      '3',
      '4',
      '6',
      '7',
      '8',
      '9',
    ])
    expect(queue.tryDequeue()).toEqual(item('forever'))
  })

  it('runs out together with others in the order they arrived', () => {
    const { clock, queue, discards } = expiringQueue()
    for (const value of ['a', 'b', 'c', 'd', 'e']) queue.tryEnqueue(value, lasting(1))
    clock.advanceBy(seconds(1))
    expect(discards.map(([value]) => value)).toEqual(['a', 'b', 'c', 'd', 'e'])
  })

  it('makes room for waiting producers, whose lifetimes only then start', async () => {
    const { clock, queue, discards } = expiringQueue({ capacity: { count: 1 } })
    queue.tryEnqueue('a', lasting(2))
    const waiting = queue.enqueue('b', lasting(2))
    clock.advanceBy(seconds(2))
    expect(await waiting).toEqual(accepted)
    clock.advanceBy(seconds(1))
    expect(queue.snapshot()).toMatchObject({ buffered: 1 })
    clock.advanceBy(seconds(1))
    expect(discards).toEqual(['a expired', 'b expired'])
  })

  it('goes by the time of the host without a time source', async () => {
    const discards: string[] = []
    const expired = Promise.withResolvers<void>()
    const queue = new Queue<string>({
      onDiscard: (value, reason) => {
        discards.push(`${value} ${reason}`)
        expired.resolve()
      },
    })
    queue.tryEnqueue('a', { item: { lifetime: '1ms' } })
    await expired.promise
    expect(discards).toEqual(['a expired'])
  })
})

describe('a value whose time has run out on arrival', () => {
  const overdue = (now: MonotonicInstant): [string, object][] => [
    ['no lifetime', { lifetime: Duration.zero }],
    ['a deadline that is now', { deadline: now }],
    ['a deadline in the past', { deadline: now.subtract(seconds(1)), lifetime: '1s' }],
  ]

  it('is discarded, even if a consumer waits or the queue is full', async () => {
    const { clock, queue, discards, types } = expiringQueue({ capacity: { count: 1 } })
    const consumer = queue.dequeue()
    for (const [name, limits] of overdue(clock.monotonicNow())) {
      expect(queue.tryEnqueue(name, { item: limits })).toEqual(discarded)
      expect(await queue.enqueue(name, { item: limits })).toEqual(discarded)
    }
    expect(types()).toEqual(['consumer.waiting', ...Array<string>(6).fill('item.expired')])
    queue.tryEnqueue('a')
    expect(await consumer).toEqual(item('a'))
    queue.tryEnqueue('b')
    expect(queue.tryEnqueue('c', lasting(0))).toEqual(discarded)
    expect(discards.at(-1)).toBe('c expired')
    expect(queue.tryDequeue()).toEqual(item('b'))
  })

  it('stays with its producer if the queue is closed or the caller was interrupted', async () => {
    const { queue, discards } = expiringQueue()
    const aborted = { signal: AbortSignal.abort('stopped'), ...lasting(0) }
    await expect(queue.enqueue('a', aborted)).rejects.toBe('stopped')
    queue.close()
    expect(() => queue.tryEnqueue('a', lasting(0))).toThrow(ClosedError)
    await expect(queue.enqueue('a', lasting(0))).rejects.toThrow(ClosedError)
    expect(discards).toEqual([])
  })

  it('is discarded at the turn of a producer whose deadline passed while it waited', async () => {
    const { clock, queue, discards } = expiringQueue({
      capacity: { count: 1 },
      waiters: { producers: 2 },
    })
    queue.tryEnqueue('a')
    const deadline = clock.monotonicNow().add(seconds(1))
    const late = queue.enqueue('late', { item: { deadline } })
    const next = queue.enqueue('next')
    clock.advanceBy(seconds(2))
    expect(queue.snapshot()).toMatchObject({ waitingProducers: 2 })
    expect(queue.tryDequeue()).toEqual(item('a'))
    expect(await late).toEqual(discarded)
    expect(await next).toEqual(accepted)
    expect(discards).toEqual(['late expired'])
  })
})

describe('with a late timer', () => {
  const late = { late: true }

  it('an expired value is never delivered', async () => {
    const { clock, queue, discards } = expiringQueue({}, late)
    queue.tryEnqueue('a', lasting(1))
    queue.tryEnqueue('b')
    queue.tryEnqueue('c', lasting(1))
    clock.advanceBy(seconds(1))
    expect(queue.tryDequeue()).toEqual(item('b'))
    expect(discards).toEqual(['a expired', 'c expired'])
    queue.tryEnqueue('d', lasting(1))
    clock.advanceBy(seconds(1))
    expect(queue.tryDequeue()).toEqual(empty)
    const waiting = queue.dequeue()
    queue.tryEnqueue('e', lasting(1))
    expect(await waiting).toEqual(item('e'))
  })

  it('an expired value keeps nobody out', async () => {
    const options = { capacity: { count: 1 }, overflow: 'reject' } as const
    const { clock, queue, discards } = expiringQueue(options, late)
    for (const value of ['a', 'b', 'c']) {
      expect(await queue.enqueue(value, lasting(1))).toEqual(accepted)
      expect(queue.tryEnqueue('full')).toEqual({ kind: 'full' })
      clock.advanceBy(seconds(1))
    }
    expect(queue.tryEnqueue('d')).toEqual(accepted)
    expect(discards).toEqual(['a expired', 'b expired', 'c expired'])
  })

  it('producers that wait go ahead of a call that finds the expired value', async () => {
    const { clock, queue } = expiringQueue({ capacity: { count: 1 } }, late)
    queue.tryEnqueue('a', lasting(1))
    const waiting = queue.enqueue('b')
    clock.advanceBy(seconds(1))
    expect(queue.tryEnqueue('c')).toEqual({ kind: 'full' })
    expect(await waiting).toEqual(accepted)
    expect(queue.tryDequeue()).toEqual(item('b'))
  })

  it('a dequeue takes the value of a producer that an expired one kept out', async () => {
    const { clock, queue } = expiringQueue({ capacity: { count: 1 } }, late)
    queue.tryEnqueue('a', lasting(1))
    const waiting = queue.enqueue('b')
    clock.advanceBy(seconds(1))
    expect(queue.tryDequeue()).toEqual(item('b'))
    expect(await waiting).toEqual(accepted)
  })

  it('an overflow strategy neither sees nor evicts expired values', () => {
    const seen: string[][] = []
    const { clock, queue, discards } = expiringQueue(
      {
        capacity: { count: 2 },
        overflow: ({ buffered }) => {
          seen.push(buffered.map(({ value }) => value))
          return { kind: 'reject' }
        },
      },
      late,
    )
    queue.tryEnqueue('a', lasting(1))
    queue.tryEnqueue('b')
    clock.advanceBy(seconds(1))
    expect(queue.tryEnqueue('c')).toEqual(accepted)
    expect(queue.tryEnqueue('d')).toEqual({ kind: 'full' })
    expect(seen).toEqual([['b', 'c']])
    expect(discards).toEqual(['a expired'])
  })

  it('a closed queue has nothing left once its values have expired', async () => {
    const { clock, queue } = expiringQueue({}, late)
    queue.tryEnqueue('a', lasting(1))
    queue.close()
    clock.advanceBy(seconds(1))
    await expect(queue.dequeue()).rejects.toThrow(ClosedError)
    expect(queue.tryDequeue()).toEqual({ kind: 'closed' })
  })

  it('disposal tells expired values from others', () => {
    const { clock, queue, discards } = expiringQueue({}, late)
    queue.tryEnqueue('a')
    queue.tryEnqueue('b', lasting(1))
    queue.tryEnqueue('c', lasting(2))
    clock.advanceBy(seconds(1))
    queue.dispose()
    expect(discards).toEqual(['b expired', 'a disposed', 'c disposed'])
  })

  it('a value that expires while its consumer is checked goes to nobody', async () => {
    const { clock, queue, discards } = expiringQueue({}, late)
    let isSlow = false
    const { scope } = lateScope(() => {
      if (isSlow) clock.advanceBy(seconds(2))
    })
    const consumer = queue.dequeue({ scope })
    isSlow = true
    queue.tryEnqueue('a', lasting(1))
    isSlow = false
    expect(discards).toEqual(['a expired'])
    expect(queue.snapshot()).toMatchObject({ buffered: 0, waitingConsumers: 1 })
    queue.tryEnqueue('b', lasting(1))
    expect(await consumer).toEqual(item('b'))
  })
})

describe('expiration with an order', () => {
  it.each<[string, QueueOptions<string>['order']]>([
    ['priority', { priority: (value) => value.length }],
    ['aging', { priority: (value) => value.length, ageByOneEvery: '1s' }],
    ['comparator', { compare: (left, right) => right.length - left.length }],
    ['groups', { fairBy: (value) => value.length, share: () => 3 }],
    ['groups and priority', { fairBy: () => 0, priority: (value) => value.length }],
  ])('by %s passes over expired values', (...[, order]) => {
    for (const late of [true, false]) {
      const { clock, queue, discards } = expiringQueue({ order }, { late })
      queue.tryEnqueue('ccc', lasting(1))
      queue.tryEnqueue('bb', lasting(1))
      queue.tryEnqueue('a', lasting(2))
      clock.advanceBy(seconds(1))
      expect(queue.tryDequeue()).toEqual(item('a'))
      expect(discards).toEqual(['ccc expired', 'bb expired'])
      expect(queue.snapshot()).toMatchObject({ buffered: 0, activeGroups: 0 })
    }
  })

  it('evicts lower priorities for a value that expires', () => {
    const { clock, queue, discards } = expiringQueue({
      capacity: { count: 1 },
      order: { priority: (value) => value.length },
      overflow: 'evict-lowest',
    })
    queue.tryEnqueue('a', lasting(1))
    expect(queue.tryEnqueue('bb', lasting(2))).toEqual(accepted)
    expect(queue.tryEnqueue('c', lasting(1))).toEqual(discarded)
    expect(clock.pendingTimerCount).toBe(1)
    clock.advanceBy(seconds(2))
    expect(discards).toEqual(['a overflow', 'c overflow', 'bb expired'])
    expect(clock.pendingTimerCount).toBe(0)
  })

  it.each(['evict-oldest', 'custom'] as const)('replaces values with %s', (name) => {
    const { clock, queue, discards } = expiringQueue({
      capacity: { count: 1 },
      overflow: name === 'custom' ? ({ buffered }) => ({ kind: 'evict', entries: buffered }) : name,
    })
    queue.tryEnqueue('a', lasting(1))
    queue.tryEnqueue('b', lasting(2))
    clock.advanceBy(seconds(1))
    expect(queue.snapshot()).toMatchObject({ buffered: 1 })
    clock.advanceBy(seconds(1))
    expect(discards).toEqual(['a overflow', 'b expired'])
  })
})

it('evicts nothing for a value whose deadline passes while the overflow strategy decides', () => {
  const { clock, queue, discards } = expiringQueue({
    capacity: { count: 1 },
    overflow: ({ buffered }) => {
      clock.advanceBy(seconds(1))
      return { kind: 'evict', entries: buffered }
    },
  })
  queue.tryEnqueue('a')
  const deadline = clock.monotonicNow().add(seconds(1))
  expect(queue.tryEnqueue('b', { item: { deadline } })).toEqual({ kind: 'discarded' })
  expect(discards).toEqual(['b expired'])
  expect(queue.tryDequeue()).toEqual(item('a'))
})

it('refuses an invalid eviction even for a value whose deadline passed meanwhile', () => {
  const { clock, queue, discards } = expiringQueue({
    capacity: { count: 2, weight: 3 },
    weight: Number,
    overflow: ({ buffered }) => {
      clock.advanceBy(seconds(1))
      return { kind: 'evict', entries: buffered.slice(0, 1) }
    },
  })
  queue.tryEnqueue('1')
  queue.tryEnqueue('2')
  const deadline = clock.monotonicNow().add(seconds(1))
  expect(() => queue.tryEnqueue('3', { item: { deadline } })).toThrow(RangeError)
  expect(discards).toEqual([])
})

it('rejects a call that is aborted while an overdue value is removed with that reason', async () => {
  const controller = new AbortController()
  const { clock, queue } = expiringQueue(
    { onDiscard: () => controller.abort('stopped') },
    { late: true },
  )
  queue.tryEnqueue('a', lasting(1))
  clock.advanceBy(seconds(1))
  const { signal } = controller
  await expect(queue.dequeue({ signal, maxWait: Duration.zero })).rejects.toBe('stopped')
})

describe('expiration with a scheduler', () => {
  const selectFirst = ({ eligible: [entry] }: SchedulerView<string>) =>
    entry === undefined ? ({ kind: 'wait' } as const) : ({ kind: 'select', entry } as const)

  it.each([true, false])(
    'shows it only values that can still leave, with late timers: %s',
    (late) => {
      const seen: string[][] = []
      const { clock, queue } = expiringQueue(
        {
          order: {
            schedule: (view) => {
              seen.push(view.eligible.map(({ value }) => value))
              return selectFirst(view)
            },
          },
        },
        { late },
      )
      queue.tryEnqueue('a', lasting(1))
      queue.tryEnqueue('b', lasting(2))
      clock.advanceBy(seconds(1))
      expect(queue.tryDequeue()).toEqual(item('b'))
      queue.tryEnqueue('c', lasting(1))
      clock.advanceBy(seconds(1))
      expect(queue.tryDequeue()).toEqual(empty)
      expect(seen.every((values) => values.join() === 'b')).toBe(true)
      expect(seen.length).toBeGreaterThan(0)
    },
  )

  it('removes values that it holds back, and asks it again', async () => {
    const seen: string[][] = []
    const { clock, queue, discards } = expiringQueue({
      order: {
        schedule: ({ eligible }) => {
          seen.push(eligible.map(({ value }) => value))
          const [entry] = eligible
          return entry === undefined || eligible.length > 1
            ? { kind: 'wait' }
            : { kind: 'select', entry }
        },
      },
    })
    queue.tryEnqueue('a', lasting(1))
    queue.tryEnqueue('b')
    const waiting = queue.dequeue()
    clock.advanceBy(seconds(1))
    expect(await waiting).toEqual(item('b'))
    expect(discards).toEqual(['a expired'])
    expect(seen).toEqual([['a', 'b'], ['b']])
  })

  it('ends the waits on a closed queue when the last value expires', async () => {
    const { clock, queue, types } = expiringQueue({ order: { schedule: () => ({ kind: 'wait' }) } })
    queue.tryEnqueue('a', lasting(1))
    const waiting = queue.dequeue().catch((error: unknown) => error)
    const loop = queue.items().next()
    queue.close()
    expect(queue.snapshot()).toMatchObject({ waitingConsumers: 2 })
    clock.advanceBy(seconds(1))
    expect(await waiting).toBeInstanceOf(ClosedError)
    expect(await loop).toEqual({ done: true, value: undefined })
    expect(types().slice(-3)).toEqual(['consumer.closed', 'consumer.closed', 'item.expired'])
    expect(clock.pendingTimerCount).toBe(0)
  })

  it.each([true, false])(
    'wakes a consumer that joins while an overdue value is removed, if the call may wait: %s',
    async (mayWait) => {
      let joined: Promise<unknown> | undefined
      const { clock, time, queue } = expiringQueue(
        {
          order: {
            schedule: ({ eligible: [entry], now }) => {
              if (entry === undefined) return { kind: 'wait' }
              return MonotonicInstant.compare(now, at) < 0
                ? { kind: 'wake', at }
                : { kind: 'select', entry }
            },
          },
          onDiscard: () => {
            joined ??= queue.dequeue()
          },
        },
        { late: true },
      )
      const at = clock.monotonicNow().add(seconds(10))
      queue.tryEnqueue('a', lasting(1))
      time.schedule = (...timer) => clock.schedule(...timer)
      queue.tryEnqueue('b')
      clock.advanceBy(seconds(2))
      const call = mayWait
        ? queue.dequeue().catch(() => 'closed')
        : queue.dequeue({ maxWait: Duration.zero }).catch(() => 'expired')
      clock.advanceBy(seconds(8))
      expect(await joined).toEqual(item('b'))
      queue.close()
      expect(await call).toBe(mayWait ? 'closed' : 'expired')
    },
  )

  it.each(['scheduler', 'clock'])(
    'rejects a call that must not wait with the reason if the %s aborts it',
    async (source) => {
      const controller = new AbortController()
      const { clock, time, queue, types } = expiringQueue({
        order: {
          schedule: () => {
            if (source === 'scheduler') controller.abort('stopped')
            return { kind: 'wait' }
          },
        },
      })
      queue.tryEnqueue('a', lasting(1))
      let reads = 0
      time.monotonicNow = () => {
        // The scheduler needs the first reading.
        if (source === 'clock' && ++reads === 2) controller.abort('stopped')
        return clock.monotonicNow()
      }
      const { signal } = controller
      await expect(queue.dequeue({ signal, maxWait: Duration.zero })).rejects.toBe('stopped')
      expect(types()).toEqual(['item.enqueued'])
    },
  )

  it('rejects a call that may not join the line with the reason if the scheduler aborts it', async () => {
    const controller = new AbortController()
    const { queue, types } = expiringQueue({
      waiters: { consumers: 0 },
      order: {
        schedule: () => {
          controller.abort('stopped')
          return { kind: 'wait' }
        },
      },
    })
    queue.tryEnqueue('a')
    await expect(queue.dequeue(controller)).rejects.toBe('stopped')
    expect(types()).toEqual(['item.enqueued'])
  })

  it('ends a call that must not wait if the clock behind its scope disposes the queue', async () => {
    const { queue } = expiringQueue({ order: { schedule: () => ({ kind: 'wait' }) } })
    queue.tryEnqueue('a')
    let last = Infinity
    let reads = 0
    const { scope } = lateScope(() => {
      if (++reads === last) queue.dispose()
    })
    const now = { scope, maxWait: Duration.zero }
    reads = 0
    await expect(queue.dequeue(now)).rejects.toThrow(WaitExpiredError)
    last = reads
    reads = 0
    await expect(queue.dequeue(now)).rejects.toThrow(ClosedError)
  })

  it('admits the next producer if the last look at the clock interrupts a heavier one', async () => {
    const { clock, time, queue } = expiringQueue({
      capacity: { weight: 3 },
      weight: Number,
      waiters: { producers: 2 },
      order: { schedule: () => ({ kind: 'wait' }) },
    })
    queue.tryEnqueue('1', lasting(5))
    const controller = new AbortController()
    const heavy = queue.enqueue('3', controller).catch((error: unknown) => error)
    const light = queue.enqueue('2')
    let reads = 0
    time.monotonicNow = () => {
      // The scheduler needs the first reading.
      if (++reads === 2) controller.abort('stopped')
      return clock.monotonicNow()
    }
    expect(queue.tryDequeue()).toEqual(empty)
    expect(queue.snapshot()).toMatchObject({ buffered: 2, waitingProducers: 0 })
    expect(await heavy).toBe('stopped')
    expect(await light).toEqual(accepted)
  })

  it('never delivers a selected value that expires while the scheduler decides', async () => {
    const { clock, queue, discards } = expiringQueue(
      {
        order: {
          schedule: (view) => {
            clock.advanceBy(seconds(1))
            return selectFirst(view)
          },
        },
      },
      { late: true },
    )
    queue.tryEnqueue('a', lasting(1))
    expect(queue.tryDequeue()).toEqual(empty)
    expect(discards).toEqual(['a expired'])
    const waiting = queue.dequeue()
    queue.tryEnqueue('b', lasting(3))
    expect(await waiting).toEqual(item('b'))
  })
})

it('reports each transition with the state that it left', () => {
  const { clock, queue, events } = expiringQueue()
  queue.tryEnqueue('a', lasting(1))
  clock.advanceBy(seconds(1))
  expect(events.map(({ type, buffered }) => [type, buffered])).toEqual([
    ['item.enqueued', 1],
    ['item.expired', 0],
  ])
})
