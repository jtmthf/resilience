import { Duration } from '@resiliencejs/time'
import { createVirtualClock } from '@resiliencejs/time/testing'
import { describe, expect, it } from '@fixture/test-runner'
import { Queue, type QueueOrder, type SchedulerView } from '../src/index.js'
import { lateScope } from './late-clock.js'
import { changingQueue, delayedQueue, whenReady, type Job } from './scheduled-queue.js'

const item = (value: unknown) => ({ kind: 'item', value })
const accepted = { kind: 'accepted' }
const seconds = (count: number) => Duration.seconds(count)

describe('a queue with a custom scheduler', () => {
  it('delivers the value that the scheduler selects', () => {
    const { queue } = delayedQueue({}, ({ eligible }) => {
      const entry = eligible.at(-1)
      return entry === undefined ? { kind: 'wait' } : { kind: 'select', entry }
    })
    for (const name of ['a', 'b']) queue.tryEnqueue({ name })
    expect(queue.tryDequeue()).toEqual(item({ name: 'b' }))
    expect(queue.tryDequeue()).toEqual(item({ name: 'a' }))
    expect(queue.tryDequeue()).toEqual({ kind: 'empty' })
  })

  it('wakes a waiting consumer at the instant that the scheduler asked for', async () => {
    const { clock, queue, decisions } = delayedQueue()
    queue.tryEnqueue({ name: 'late', after: 5 })
    queue.tryEnqueue({ name: 'early', after: 2 })
    expect(queue.tryDequeue()).toEqual({ kind: 'empty' })
    const first = queue.dequeue()
    const second = queue.dequeue()
    expect(clock.pendingTimerCount).toBe(1)
    const before = decisions.count
    clock.advanceBy(seconds(1))
    expect(decisions.count).toBe(before)
    expect(queue.snapshot()).toMatchObject({ buffered: 2, waitingConsumers: 2 })
    clock.advanceBy(seconds(1))
    expect(await first).toEqual(item({ name: 'early', after: 2 }))
    expect(queue.snapshot()).toMatchObject({ buffered: 1, waitingConsumers: 1 })
    clock.advanceBy(seconds(3))
    expect(await second).toEqual(item({ name: 'late', after: 5 }))
    expect(clock.pendingTimerCount).toBe(0)
  })

  it('gives the scheduler frozen entries, one instant and whether the queue is closed', () => {
    const views: SchedulerView<Job>[] = []
    let readings = 0
    const clock = createVirtualClock({ monotonic: seconds(7) })
    const start = clock.monotonicNow()
    const queue = new Queue<Job>({
      weight: ({ after = 1 }) => after,
      order: {
        schedule(view) {
          views.push(view)
          return { kind: 'wait' }
        },
      },
      time: {
        ...clock,
        monotonicNow: () => {
          readings++
          return clock.monotonicNow()
        },
      },
    })
    const job = { name: 'a', after: 3 }
    queue.tryEnqueue(job)
    expect(readings).toBe(1)
    clock.advanceBy(seconds(2))
    queue.tryDequeue()
    expect(readings).toBe(2)
    queue.close()
    queue.tryDequeue()
    const [first, second] = views
    expect(first?.now.equals(start.add(seconds(2)))).toBe(true)
    expect([first?.closed, second?.closed]).toEqual([false, true])
    const [entry] = first?.eligible ?? []
    expect(entry).toEqual({ value: job, weight: 3, enqueuedAt: start })
    expect(Object.isFrozen(entry)).toBe(true)
    // Entries keep their identity, so a schedule can remember what it knows about them.
    expect(second?.eligible[0]).toBe(entry)
  })

  it('decides by the instant at which it accepts a value for a waiting consumer', () => {
    const instants: boolean[] = []
    const { queue } = delayedQueue({}, ({ eligible, now }) => {
      instants.push(eligible.at(-1)?.enqueuedAt === now)
      return { kind: 'wait' }
    })
    void queue.dequeue()
    queue.tryEnqueue({ name: 'a' })
    expect(instants).toEqual([true])
  })

  it('asks the scheduler only when a consumer could receive a value', () => {
    const { clock, queue, decisions } = delayedQueue()
    queue.tryEnqueue({ name: 'a' })
    queue.tryEnqueue({ name: 'b' })
    clock.advanceBy(Duration.days(1))
    queue.snapshot()
    expect(decisions.count).toBe(0)
    void queue.dequeue()
    expect(decisions.count).toBe(1)
    void queue.dequeue()
    expect(decisions.count).toBe(1)
  })

  it('decides again when a value arrives and forgets the earlier wake-up', async () => {
    const { clock, queue } = delayedQueue()
    queue.tryEnqueue({ name: 'late', after: 9 })
    const delivery = queue.dequeue()
    queue.tryEnqueue({ name: 'soon', after: 3 })
    expect(clock.pendingTimerCount).toBe(1)
    queue.tryEnqueue({ name: 'now', after: 0 })
    expect(await delivery).toEqual(item({ name: 'now', after: 0 }))
    expect(clock.pendingTimerCount).toBe(0)
  })

  it('decides again when the queue closes', async () => {
    const { queue } = delayedQueue()
    for (const name of ['a', 'b']) queue.tryEnqueue({ name })
    const deliveries = [queue.dequeue(), queue.dequeue(), queue.dequeue()]
    const outcomes = Promise.allSettled(deliveries)
    queue.close()
    expect(await outcomes).toMatchObject([
      { value: item({ name: 'a' }) },
      { value: item({ name: 'b' }) },
      { reason: { code: 'ERR_CLOSED' } },
    ])
  })

  it('can age values by its own rule', () => {
    // A cost stops counting once a value has waited ten seconds for each unit.
    const { clock, queue } = delayedQueue({}, ({ eligible, now }) => {
      const cost = ({ value, enqueuedAt }: (typeof eligible)[number]) =>
        Math.max(0, (value.after ?? 0) * 10 - Number(now.since(enqueuedAt).nanoseconds) / 1e9)
      const [entry] = eligible.toSorted((left, right) => cost(left) - cost(right))
      return entry === undefined ? { kind: 'wait' } : { kind: 'select', entry }
    })
    queue.tryEnqueue({ name: 'costly', after: 5 })
    clock.advanceBy(seconds(30))
    queue.tryEnqueue({ name: 'cheap', after: 1 })
    queue.tryEnqueue({ name: 'medium', after: 3 })
    expect(queue.tryDequeue()).toMatchObject({ value: { name: 'cheap' } })
    expect(queue.tryDequeue()).toMatchObject({ value: { name: 'costly' } })
  })

  it('lets producers wait while every value is held back', async () => {
    const { clock, queue } = delayedQueue({ capacity: { count: 1 } })
    queue.tryEnqueue({ name: 'a', after: 2 })
    const consumers = [queue.dequeue(), queue.dequeue()]
    const producer = queue.enqueue({ name: 'b', after: 3 })
    expect(queue.snapshot()).toMatchObject({ waitingProducers: 1, waitingConsumers: 2 })
    clock.advanceBy(seconds(2))
    expect(await producer).toEqual(accepted)
    clock.advanceBy(seconds(3))
    expect(await Promise.all(consumers)).toMatchObject([
      { value: { name: 'a' } },
      { value: { name: 'b' } },
    ])
  })

  it('serves a loop', async () => {
    const { clock, queue } = delayedQueue()
    queue.tryEnqueue({ name: 'b', after: 2 })
    queue.tryEnqueue({ name: 'a', after: 1 })
    queue.close()
    const names: string[] = []
    const loop = (async () => {
      for await (const { name } of queue) names.push(name)
    })()
    await clock.advanceByAsync(seconds(2))
    await loop
    expect(names).toEqual(['a', 'b'])
  })

  it('uses the time of the host by default', async () => {
    const queue = new Queue<Job>({ order: { schedule: whenReady } })
    queue.tryEnqueue({ name: 'a', after: 0.01 })
    expect(queue.tryDequeue()).toEqual({ kind: 'empty' })
    expect(await queue.dequeue()).toMatchObject({ value: { name: 'a' } })
  })
})

describe('the wake-up of a scheduler', () => {
  it('is cancelled once nobody waits for it', async () => {
    const { clock, queue } = delayedQueue()
    queue.tryEnqueue({ name: 'a', after: 5 })
    const controller = new AbortController()
    const interrupted = queue.dequeue({ signal: controller.signal })
    const iterator = queue.items()
    const left = iterator.next()
    expect(clock.pendingTimerCount).toBe(1)
    controller.abort('stopped')
    expect(clock.pendingTimerCount).toBe(1)
    void iterator.return()
    expect(clock.pendingTimerCount).toBe(0)
    await expect(interrupted).rejects.toBe('stopped')
    expect(await left).toEqual({ done: true, value: undefined })

    const again = new AbortController()
    const last = queue.dequeue({ signal: again.signal })
    again.abort('stopped')
    expect(clock.pendingTimerCount).toBe(0)
    await expect(last).rejects.toBe('stopped')
    clock.advanceBy(seconds(5))
    expect(queue.tryDequeue()).toMatchObject({ value: { name: 'a' } })
  })

  it('is cancelled by disposal, which discards the values', async () => {
    const discarded: string[] = []
    const { clock, queue } = delayedQueue({ onDiscard: ({ name }) => discarded.push(name) })
    queue.tryEnqueue({ name: 'a', after: 5 })
    const delivery = queue.dequeue()
    queue.dispose()
    expect(clock.pendingTimerCount).toBe(0)
    expect(discarded).toEqual(['a'])
    await expect(delivery).rejects.toMatchObject({ code: 'ERR_CLOSED' })
  })

  it('has no effect if a time source runs it after it was cancelled', () => {
    const clock = createVirtualClock()
    const callbacks: (() => void)[] = []
    const { queue, decisions } = delayedQueue({
      time: {
        ...clock,
        schedule: (_delay, callback) => {
          callbacks.push(callback)
          return { cancel() {} }
        },
      },
    })
    queue.tryEnqueue({ name: 'a', after: 5 })
    void queue.dequeue()
    queue.tryEnqueue({ name: 'b', after: 3 })
    const { count } = decisions
    callbacks[0]?.()
    expect(decisions.count).toBe(count)
    // One that is early only decides again.
    callbacks[1]?.()
    expect(decisions.count).toBe(count + 1)
    expect(queue.snapshot()).toMatchObject({ buffered: 2, waitingConsumers: 1, failed: false })
  })
})

describe('a queue whose scheduler is deciding', () => {
  it('refuses every change', () => {
    const { queue, current } = changingQueue()
    queue.tryEnqueue({ name: 'a', after: 0 })
    const errors: unknown[] = []
    current.schedule = (view) => {
      for (const change of [
        () => queue.tryEnqueue({ name: 'b' }),
        () => queue.tryDequeue(),
        () => queue.close(),
        () => queue.dispose(),
      ]) {
        try {
          change()
        } catch (error) {
          errors.push(error)
        }
      }
      expect(queue.snapshot().buffered).toBe(1)
      return whenReady(view)
    }
    expect(queue.tryDequeue()).toMatchObject({ value: { name: 'a' } })
    expect(errors).toHaveLength(4)
    for (const error of errors) {
      expect(error).toMatchObject({
        message: 'The queue cannot be used while its scheduler decides',
      })
    }
    expect(queue.tryEnqueue({ name: 'b' })).toEqual(accepted)
  })

  it('keeps the value if the scheduler interrupts the dequeue', async () => {
    const { clock, queue, current } = changingQueue()
    queue.tryEnqueue({ name: 'a', after: 0 })
    const controller = new AbortController()
    current.schedule = (view) => {
      controller.abort('stopped')
      return whenReady(view)
    }
    await expect(queue.dequeue({ signal: controller.signal })).rejects.toBe('stopped')
    expect(queue.snapshot()).toMatchObject({ buffered: 1, waitingConsumers: 0 })

    // The same for one that has to wait, whose wake-up nobody needs.
    const waiting = new AbortController()
    current.schedule = ({ now }) => {
      waiting.abort('stopped')
      return { kind: 'wake', at: now.add(seconds(1)) }
    }
    await expect(queue.dequeue({ signal: waiting.signal })).rejects.toBe('stopped')
    expect(clock.pendingTimerCount).toBe(0)
  })

  it('serves the next consumer if the scheduler interrupts the first', async () => {
    const { clock, queue, current } = changingQueue()
    queue.tryEnqueue({ name: 'a', after: 1 })
    const controller = new AbortController()
    const first = queue.dequeue({ signal: controller.signal })
    const second = queue.dequeue()
    current.schedule = (view) => {
      controller.abort('stopped')
      return whenReady(view)
    }
    clock.advanceBy(seconds(1))
    await expect(first).rejects.toBe('stopped')
    expect(await second).toMatchObject({ value: { name: 'a' } })
  })

  it('leaves no wake-up behind if the scheduler interrupts the last consumer', async () => {
    const { clock, queue, current } = changingQueue()
    queue.tryEnqueue({ name: 'a', after: 1 })
    const controller = new AbortController()
    const delivery = queue.dequeue({ signal: controller.signal })
    current.schedule = ({ now }) => {
      controller.abort('stopped')
      return { kind: 'wake', at: now.add(seconds(1)) }
    }
    clock.advanceBy(seconds(1))
    await expect(delivery).rejects.toBe('stopped')
    expect(clock.pendingTimerCount).toBe(0)
  })
})

describe('a consumer whose clock uses the queue as a value is handed over', () => {
  it('receives what was selected, whatever arrives meanwhile', async () => {
    let onRead = () => {}
    const { clock, queue } = changingQueue()
    const { scope } = lateScope(() => onRead())
    queue.tryEnqueue({ name: 'a', after: 1 })
    const first = queue.dequeue({ scope })
    // Were each arrival to start over, this would never end.
    onRead = () => void queue.tryEnqueue({ name: 'more', after: 0 })
    clock.advanceBy(seconds(1))
    onRead = () => {}
    expect(await first).toMatchObject({ value: { name: 'a' } })
  })

  it('keeps waiting if the selected value was evicted', async () => {
    let onRead = () => {}
    const discarded: string[] = []
    const { clock, queue } = changingQueue({
      capacity: { count: 1 },
      overflow: 'evict-oldest',
      onDiscard: ({ name }) => discarded.push(name),
    })
    const { scope } = lateScope(() => onRead())
    queue.tryEnqueue({ name: 'a', after: 1 })
    const delivery = queue.dequeue({ scope })
    onRead = () => {
      onRead = () => {}
      queue.tryEnqueue({ name: 'b', after: 2 })
    }
    clock.advanceBy(seconds(1))
    expect(discarded).toEqual(['a'])
    expect(queue.snapshot()).toMatchObject({ buffered: 1, waitingConsumers: 1 })
    clock.advanceBy(seconds(2))
    expect(await delivery).toMatchObject({ value: { name: 'b' } })
  })

  it('receives nothing if the queue was disposed', async () => {
    let onRead = () => {}
    const { clock, queue } = changingQueue()
    const { scope } = lateScope(() => onRead())
    queue.tryEnqueue({ name: 'a', after: 1 })
    const delivery = queue.dequeue({ scope })
    onRead = () => queue.dispose()
    clock.advanceBy(seconds(1))
    await expect(delivery).rejects.toMatchObject({ code: 'ERR_CLOSED' })
    expect(queue.snapshot()).toMatchObject({ buffered: 0, waitingConsumers: 0, failed: false })
  })
})

describe('the scheduler option', () => {
  const schedule = () => ({ kind: 'wait' })
  it.each<[string, object]>([
    ['a schedule that is no function', { order: { schedule: 'fifo' } }],
    ['a priority as well', { order: { schedule, priority: () => 0 } }],
    ['a comparator as well', { order: { schedule, compare: () => 0 } }],
    ['aging as well', { order: { schedule, ageByOneEvery: '1s' } }],
    ['no buffer', { order: { schedule }, capacity: { count: 0 }, waiters: { producers: 1 } }],
    ['evict-lowest', { order: { schedule }, capacity: { count: 1 }, overflow: 'evict-lowest' }],
    [
      'a time source without timers',
      { order: { schedule }, time: { monotonicNow: () => createVirtualClock().monotonicNow() } },
    ],
  ])('refuses %s', (...[, options]) => {
    expect(() => new Queue<Job>(options as { order: QueueOrder<Job> })).toThrow(TypeError)
  })
})
