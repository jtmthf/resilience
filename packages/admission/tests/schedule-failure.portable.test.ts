import { Duration } from '@resiliencejs/time'
import { createVirtualClock } from '@resiliencejs/time/testing'
import { describe, expect, it } from '@fixture/test-runner'
import type { QueueOptions, SchedulerView } from '../src/index.js'
import { lateScope } from './late-clock.js'
import { changingQueue, delayedQueue, whenReady, type Job } from './scheduled-queue.js'

const accepted = { kind: 'accepted' }
const seconds = (count: number) => Duration.seconds(count)
const failure = new Error('undecided')
const fail = (): never => {
  throw failure
}

describe('a scheduler that fails', () => {
  const foreign = Object.freeze({
    value: { name: 'a' },
    weight: 1,
    enqueuedAt: createVirtualClock().monotonicNow(),
  })
  it.each<[string, (view: SchedulerView<Job>) => unknown, unknown]>([
    ['throws', fail, failure],
    ['returns nothing', () => undefined, TypeError],
    ['returns a promise', () => Promise.resolve({ kind: 'wait' }), TypeError],
    ['returns an unknown kind', () => ({ kind: 'skip' }), TypeError],
    ['selects nothing', () => ({ kind: 'select' }), TypeError],
    ['selects an entry that it made up', () => ({ kind: 'select', entry: foreign }), TypeError],
    ['copies an entry', ({ eligible: [e] }) => ({ kind: 'select', entry: { ...e } }), TypeError],
    ['wakes now', ({ now }) => ({ kind: 'wake', at: now }), RangeError],
    ['wakes earlier', ({ now }) => ({ kind: 'wake', at: now.subtract(seconds(1)) }), RangeError],
    ['wakes after a duration', () => ({ kind: 'wake', at: seconds(1) }), TypeError],
    ['wakes never', () => ({ kind: 'wake' }), TypeError],
    [
      'wakes on another timeline',
      () => ({ kind: 'wake', at: createVirtualClock().monotonicNow().add(Duration.days(9)) }),
      RangeError,
    ],
  ])('leaves the queue as it was if it %s', async (...[, schedule, expected]) => {
    const { clock, queue, current } = changingQueue()
    queue.tryEnqueue({ name: 'a', after: 1 })
    current.schedule = schedule as typeof whenReady
    const before = queue.snapshot()
    expect(() => queue.tryDequeue()).toThrow(expected)
    const outcome = await queue.dequeue().catch((error: unknown) => error)
    if (expected === failure) expect(outcome).toBe(failure)
    else expect(outcome).toBeInstanceOf(expected)
    expect(queue.snapshot()).toEqual(before)
    expect(clock.pendingTimerCount).toBe(0)
    current.schedule = whenReady
    clock.advanceBy(seconds(1))
    expect(queue.tryDequeue()).toMatchObject({ value: { name: 'a' } })
  })

  it('refuses an entry that has left', () => {
    const { queue, current } = changingQueue()
    queue.tryEnqueue({ name: 'a', after: 0 })
    queue.tryEnqueue({ name: 'b', after: 0 })
    let left: SchedulerView<Job>['eligible'][number] | undefined
    current.schedule = (view) => {
      left = view.eligible[0]
      return whenReady(view)
    }
    queue.tryDequeue()
    current.schedule = () =>
      left === undefined ? { kind: 'wait' } : { kind: 'select', entry: left }
    expect(() => queue.tryDequeue()).toThrow(TypeError)
    expect(queue.snapshot().buffered).toBe(1)
  })

  it('fails the enqueue that a waiting consumer needed a decision for', async () => {
    const { clock, queue, current, types } = changingQueue()
    queue.tryEnqueue({ name: 'a', after: 5 })
    const delivery = queue.dequeue()
    const before = queue.snapshot()
    const reported = types().length
    current.schedule = fail
    expect(() => queue.tryEnqueue({ name: 'b' })).toThrow(failure)
    await expect(queue.enqueue({ name: 'b' })).rejects.toBe(failure)
    expect(queue.snapshot()).toEqual(before)
    expect(types()).toHaveLength(reported)
    // The earlier wake-up still stands.
    current.schedule = whenReady
    clock.advanceBy(seconds(5))
    expect(await delivery).toMatchObject({ value: { name: 'a' } })
  })

  it.each(['evict-oldest', 'custom'] as const)(
    'evicts nothing for an enqueue that fails (%s)',
    async (overflow) => {
      const discarded: string[] = []
      const { queue, current } = changingQueue({
        capacity: { count: 2 },
        overflow:
          overflow === 'custom'
            ? ({ buffered }) => ({ kind: 'evict', entries: buffered.slice(0, 1) })
            : overflow,
        onDiscard: ({ name }) => discarded.push(name),
      })
      for (const name of ['a', 'b']) queue.tryEnqueue({ name })
      const delivery = queue.dequeue()
      const seen: string[][] = []
      current.schedule = ({ eligible }) => {
        seen.push(eligible.map(({ value }) => value.name))
        return fail()
      }
      expect(() => queue.tryEnqueue({ name: 'c' })).toThrow(failure)
      expect(seen).toEqual([['b', 'c']])
      expect(discarded).toEqual([])
      expect(queue.snapshot()).toMatchObject({ buffered: 2, waitingConsumers: 1, failed: false })
      current.schedule = whenReady
      expect(queue.tryEnqueue({ name: 'c', after: 0 })).toEqual(accepted)
      expect(discarded).toEqual(['a'])
      expect(await delivery).toMatchObject({ value: { name: 'c' } })
    },
  )

  it('fails only the waiting producer whose value it could not decide about', async () => {
    const { clock, queue, current, types } = changingQueue({
      capacity: { count: 1 },
      waiters: { producers: 2 },
    })
    queue.tryEnqueue({ name: 'a', after: 1 })
    const consumers = [queue.dequeue(), queue.dequeue()]
    const producers = [
      queue.enqueue({ name: 'b', after: 0 }),
      queue.enqueue({ name: 'c', after: 0 }),
    ]
    const outcomes = Promise.allSettled(producers)
    current.schedule = (view) =>
      view.eligible.some(({ value }) => value.name === 'b') ? fail() : whenReady(view)
    clock.advanceBy(seconds(1))
    expect(await outcomes).toEqual([
      { status: 'rejected', reason: failure },
      { status: 'fulfilled', value: accepted },
    ])
    expect(await Promise.all(consumers)).toMatchObject([
      { value: { name: 'a' } },
      { value: { name: 'c' } },
    ])
    expect(types()).toContain('producer.failed')
    expect(queue.snapshot().failed).toBe(false)
  })

  it('leaves the value with its producer if the clock fails', async () => {
    const clock = createVirtualClock()
    let read = () => clock.monotonicNow()
    const time = { ...clock, monotonicNow: () => read() }
    const { queue } = delayedQueue({ time })
    queue.tryEnqueue({ name: 'a', after: 0 })
    read = fail
    expect(() => queue.tryEnqueue({ name: 'b' })).toThrow(failure)
    expect(() => queue.tryDequeue()).toThrow(failure)
    await expect(queue.dequeue()).rejects.toBe(failure)
    expect(queue.snapshot()).toMatchObject({ buffered: 1, waitingConsumers: 0, failed: false })
  })

  it('fails the dequeue whose wake-up cannot be started', async () => {
    const clock = createVirtualClock()
    const { queue } = delayedQueue({ time: { ...clock, schedule: fail } })
    queue.tryEnqueue({ name: 'a', after: 1 })
    await expect(queue.dequeue()).rejects.toBe(failure)
    expect(queue.snapshot()).toMatchObject({ buffered: 1, waitingConsumers: 0, failed: false })
  })
})

describe('a scheduler that fails when no call asked', () => {
  /** Fails on a wake-up, with two consumers and a producer waiting. */
  function failedQueue(options: QueueOptions<Job> = {}) {
    const parts = changingQueue({ capacity: { count: 1 }, ...options })
    const { clock, queue, current } = parts
    queue.tryEnqueue({ name: 'a', after: 1 })
    const waits = Promise.allSettled([
      queue.dequeue(),
      queue.items().next(),
      queue.enqueue({ name: 'b' }),
    ])
    current.schedule = fail
    parts.events.length = 0
    clock.advanceBy(seconds(1))
    return { ...parts, waits }
  }

  it('rejects every wait with its error and reports it', async () => {
    const { clock, queue, events, types, waits } = failedQueue()
    const rejected = { status: 'rejected', reason: failure }
    expect(await waits).toEqual([rejected, rejected, rejected])
    expect(types()).toEqual([
      'scheduler.failed',
      'producer.failed',
      'consumer.failed',
      'consumer.failed',
    ])
    expect(events[0]).toEqual({ type: 'scheduler.failed', error: failure, ...queue.snapshot() })
    expect(queue.snapshot()).toEqual({
      buffered: 1,
      bufferedWeight: 1,
      waitingProducers: 0,
      waitingConsumers: 0,
      closed: false,
      failed: true,
      activeGroups: 0,
      waitingForReadiness: 0,
      intakePaused: false,
    })
    expect(clock.pendingTimerCount).toBe(0)
  })

  it('keeps the queue from being used, even if the scheduler would work again', async () => {
    const { queue, current, waits } = failedQueue()
    await waits
    current.schedule = whenReady
    expect(() => queue.tryEnqueue({ name: 'c' })).toThrow(failure)
    await expect(queue.enqueue({ name: 'c' })).rejects.toBe(failure)
    expect(() => queue.tryDequeue()).toThrow(failure)
    await expect(queue.dequeue()).rejects.toBe(failure)
    await expect(queue.items().next()).rejects.toBe(failure)
    queue.close()
    expect(() => queue.tryDequeue()).toThrow(failure)
    expect(queue.snapshot()).toMatchObject({ buffered: 1, closed: true, failed: true })
  })

  it('leaves the values to be recovered by disposal', async () => {
    const discarded: string[] = []
    const { queue, waits } = failedQueue({
      onDiscard: ({ name }, reason) => discarded.push(`${name} ${reason}`),
    })
    await waits
    expect(discarded).toEqual([])
    queue.dispose()
    expect(discarded).toEqual(['a disposed'])
    expect(queue.tryDequeue()).toEqual({ kind: 'closed' })
  })

  it('does not undo a handoff that came first', async () => {
    const { queue, current } = changingQueue()
    queue.tryEnqueue({ name: 'a', after: 9 })
    const consumers = Promise.allSettled([queue.dequeue(), queue.dequeue()])
    current.schedule = ({ eligible }) => {
      const entry = eligible[1]
      return entry === undefined ? fail() : { kind: 'select', entry }
    }
    expect(queue.tryEnqueue({ name: 'b' })).toEqual(accepted)
    expect(await consumers).toMatchObject([
      { value: { value: { name: 'b' } } },
      { reason: failure },
    ])
    expect(queue.snapshot()).toMatchObject({ buffered: 1, failed: true })
  })

  it('does not make close() fail', async () => {
    const { queue, current } = changingQueue()
    queue.tryEnqueue({ name: 'a' })
    const delivery = queue.dequeue()
    current.schedule = fail
    queue.close()
    await expect(delivery).rejects.toBe(failure)
    expect(queue.snapshot()).toMatchObject({ buffered: 1, closed: true, failed: true })
  })

  it('ends a wait with its own deadline if that had passed', async () => {
    const { clock, queue, current } = changingQueue()
    queue.tryEnqueue({ name: 'a', after: 1 })
    const { scope, expire } = lateScope()
    const overdue = queue.dequeue({ scope })
    const other = queue.dequeue()
    const outcomes = Promise.allSettled([overdue, other])
    current.schedule = fail
    expire()
    clock.advanceBy(seconds(1))
    expect(await outcomes).toMatchObject([
      { reason: { name: 'DeadlineExceededError' } },
      { reason: failure },
    ])
  })

  it('is not hidden or worsened by an observer that throws', async () => {
    const { queue, waits } = failedQueue({ onEvent: fail })
    const rejected = { status: 'rejected', reason: failure }
    expect(await waits).toEqual([rejected, rejected, rejected])
    expect(queue.snapshot().failed).toBe(true)
  })
})
