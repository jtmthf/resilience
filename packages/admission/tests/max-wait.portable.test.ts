import { createCancellationScope, DeadlineExceededError } from '@resiliencejs/cancellation'
import { ClosedError } from '@resiliencejs/sync'
import { Deadline, Duration, type Clock, type Timer } from '@resiliencejs/time'
import { createVirtualClock } from '@resiliencejs/time/testing'
import { describe, expect, it } from '@fixture/test-runner'
import { Queue, WaitExpiredError, type QueueEvent, type QueueOptions } from '../src/index.js'

const accepted = { kind: 'accepted' }
const seconds = (count: number) => Duration.seconds(count)
const reasonOf = (wait: Promise<unknown>) =>
  wait.then(
    () => 'fulfilled',
    (error: unknown) => error,
  )

/** A queue on a virtual clock. Its timers never fire if they are `late`. */
function timedQueue(options: QueueOptions<string> = {}, { late = false } = {}) {
  const clock = createVirtualClock({ monotonic: Duration.hours(1) })
  const time: Pick<Clock, 'monotonicNow'> & Timer = {
    monotonicNow: () => clock.monotonicNow(),
    schedule: (...timer) => (late ? { cancel() {} } : clock.schedule(...timer)),
  }
  const events: QueueEvent['type'][] = []
  const queue = new Queue<string>({ time, onEvent: ({ type }) => events.push(type), ...options })
  return { clock, time, queue, events }
}

/** One that is full, so that producers wait. */
function fullQueue(lateness?: { readonly late: boolean }) {
  const parts = timedQueue({ capacity: { count: 1 }, waiters: { producers: 3 } }, lateness)
  parts.queue.tryEnqueue('a')
  return parts
}

describe('maxWait', () => {
  it('ends the wait of a producer, who keeps the value', async () => {
    const { clock, queue, events } = fullQueue()
    const waiting = reasonOf(queue.enqueue('b', { maxWait: seconds(2) }))
    clock.advanceBy(seconds(1))
    expect(queue.snapshot()).toMatchObject({ waitingProducers: 1 })
    clock.advanceBy(seconds(1))
    expect(queue.snapshot()).toMatchObject({ buffered: 1, waitingProducers: 0 })
    const reason = await waiting
    expect(reason).toBeInstanceOf(WaitExpiredError)
    expect(reason).toMatchObject({ name: 'WaitExpiredError', code: 'ERR_WAIT_EXPIRED' })
    expect(WaitExpiredError.is(reason)).toBe(true)
    expect(events.slice(1)).toEqual(['producer.waiting', 'producer.expired'])
    expect(queue.tryDequeue()).toEqual({ kind: 'item', value: 'a' })
    expect(queue.tryDequeue()).toEqual({ kind: 'empty' })
  })

  it('ends the wait of a consumer, and the value goes to the next one', async () => {
    const { clock, queue, events } = timedQueue()
    const first = reasonOf(queue.dequeue({ maxWait: '1s' }))
    const second = queue.dequeue({ maxWait: '2s' })
    clock.advanceBy(seconds(1))
    queue.tryEnqueue('a')
    expect(await first).toBeInstanceOf(WaitExpiredError)
    expect(await second).toEqual({ kind: 'item', value: 'a' })
    expect(events).toEqual([
      'consumer.waiting',
      'consumer.waiting',
      'consumer.expired',
      'item.enqueued',
      'item.dequeued',
    ])
    expect(clock.pendingTimerCount).toBe(0)
  })

  it('lets the next producer in if only the value of the first was too heavy', async () => {
    const { clock, queue } = timedQueue({
      capacity: { weight: 5 },
      weight: ({ length }) => length,
      waiters: { producers: 2 },
    })
    queue.tryEnqueue('abc')
    const heavy = reasonOf(queue.enqueue('abcd', { maxWait: '1s' }))
    const light = queue.enqueue('ab')
    clock.advanceBy(seconds(1))
    expect(await heavy).toBeInstanceOf(WaitExpiredError)
    expect(await light).toEqual(accepted)
  })

  it.each(['enqueue', 'dequeue'] as const)(
    'bounds both sides of a queue without a buffer, as for %s()',
    async (side) => {
      const { clock, queue } = timedQueue({ capacity: { count: 0 }, waiters: { producers: 1 } })
      const options = { maxWait: '1s' } as const
      const wait = side === 'enqueue' ? queue.enqueue('a', options) : queue.dequeue(options)
      const reason = reasonOf(wait)
      clock.advanceBy(seconds(1))
      expect(await reason).toBeInstanceOf(WaitExpiredError)
      expect(queue.tryEnqueue('b')).toEqual({ kind: 'full' })
      expect(queue.tryDequeue()).toEqual({ kind: 'empty' })
    },
  )

  it('applies to each turn of a loop', async () => {
    const { clock, queue } = timedQueue()
    const items = queue.items({ maxWait: '2s' })
    for (const value of ['a', 'b']) {
      const next = items.next()
      clock.advanceBy(seconds(1))
      queue.tryEnqueue(value)
      expect(await next).toEqual({ done: false, value })
    }
    const last = reasonOf(items.next())
    clock.advanceBy(seconds(2))
    expect(await last).toBeInstanceOf(WaitExpiredError)
  })

  it('counts from the call, including what the weight function takes', async () => {
    const clock = createVirtualClock()
    const queue = new Queue<string>({
      time: clock,
      capacity: { weight: 1 },
      waiters: { producers: 1 },
      weight: () => {
        clock.advanceBy(seconds(1))
        return 1
      },
    })
    queue.tryEnqueue('a')
    const waiting = reasonOf(queue.enqueue('b', { maxWait: '3s' }))
    clock.advanceBy(seconds(2))
    expect(await waiting).toBeInstanceOf(WaitExpiredError)
  })

  it('ends a wait by the time of the host without a time source', async () => {
    await expect(new Queue().dequeue({ maxWait: '1ms' })).rejects.toThrow(WaitExpiredError)
  })

  it.each(['soon', 5, -1])('rejects the invalid duration %s', async (maxWait) => {
    const { queue } = timedQueue()
    const options = { maxWait: maxWait as '1s' }
    expect(await reasonOf(queue.dequeue(options))).toBeInstanceOf(Error)
    expect(await reasonOf(queue.enqueue('a', options))).toBeInstanceOf(Error)
    expect(queue.snapshot()).toMatchObject({ buffered: 0, waitingConsumers: 0 })
  })

  it('needs a time source that can start timers', async () => {
    const clock = createVirtualClock()
    const queue = new Queue({ time: { monotonicNow: () => clock.monotonicNow() } })
    await expect(queue.dequeue({ maxWait: '1s' })).rejects.toThrow(
      new TypeError('maxWait requires a time source that can start timers'),
    )
  })
})

describe('a maxWait of zero', () => {
  const now = { maxWait: Duration.zero }

  it('lets a call succeed at once', async () => {
    const { queue } = timedQueue()
    expect(await queue.enqueue('a', now)).toEqual(accepted)
    expect(await queue.dequeue(now)).toEqual({ kind: 'item', value: 'a' })
  })

  it('meets a caller that already waits at a queue without a buffer', async () => {
    const { queue } = timedQueue({ capacity: { count: 0 }, waiters: { producers: 1 } })
    const consumer = queue.dequeue()
    expect(await queue.enqueue('a', now)).toEqual(accepted)
    expect(await consumer).toEqual({ kind: 'item', value: 'a' })
    const producer = queue.enqueue('b')
    expect(await queue.dequeue(now)).toEqual({ kind: 'item', value: 'b' })
    expect(await producer).toEqual(accepted)
  })

  it('never waits and starts no timer', async () => {
    const { clock, queue, events } = fullQueue()
    const refused = reasonOf(queue.enqueue('b', now))
    expect(queue.snapshot()).toMatchObject({ waitingProducers: 0 })
    expect(await refused).toBeInstanceOf(WaitExpiredError)
    queue.tryDequeue()
    expect(await reasonOf(queue.dequeue(now))).toBeInstanceOf(WaitExpiredError)
    expect(clock.pendingTimerCount).toBe(0)
    expect(events).toEqual([
      'item.enqueued',
      'producer.expired',
      'item.dequeued',
      'consumer.expired',
    ])
  })

  it('does not count towards the callers that can wait', async () => {
    const { queue } = timedQueue({ waiters: { consumers: 0 } })
    expect(await reasonOf(queue.dequeue(now))).toBeInstanceOf(WaitExpiredError)
  })

  it('reports closure first', async () => {
    const { queue } = timedQueue()
    queue.close()
    expect(await reasonOf(queue.enqueue('a', now))).toBeInstanceOf(ClosedError)
    expect(await reasonOf(queue.dequeue(now))).toBeInstanceOf(ClosedError)
  })

  it('reports an inherited deadline that has passed first, even if the call could succeed', async () => {
    const { clock, queue } = timedQueue()
    queue.tryEnqueue('a')
    const scope = createCancellationScope({
      deadline: Deadline.after(seconds(1), clock),
      time: clock,
    })
    clock.advanceBy(seconds(1))
    expect(await reasonOf(queue.enqueue('b', { scope, ...now }))).toBeInstanceOf(
      DeadlineExceededError,
    )
    expect(await reasonOf(queue.dequeue({ scope, ...now }))).toBeInstanceOf(DeadlineExceededError)
    expect(queue.snapshot()).toMatchObject({ buffered: 1 })
  })
})

for (const late of [true, false]) {
  describe(`the earliest limit ends a wait, with late timers: ${late}`, () => {
    const limits: [number, number, string][] = [
      [1, 2, 'consumer.expired'],
      [2, 1, 'consumer.interrupted'],
      // Equal limits end the operation that the wait belongs to.
      [2, 2, 'consumer.interrupted'],
    ]
    it.each(limits)('a maxWait of %s s and a deadline in %s s', async (...row) => {
      const [maxWait, deadline, event] = row
      const { clock, time, queue, events } = timedQueue({}, { late })
      const scope = createCancellationScope({
        deadline: Deadline.after(seconds(deadline), time),
        time,
      })
      const reason = reasonOf(queue.dequeue({ scope, maxWait: seconds(maxWait) }))
      clock.advanceBy(seconds(3))
      // With late timers, only now does anything notice.
      queue.tryEnqueue('a')
      const expected = event === 'consumer.expired' ? WaitExpiredError : DeadlineExceededError
      expect(await reason).toBeInstanceOf(expected)
      expect(events.filter((type) => type.startsWith('consumer'))).toEqual([
        'consumer.waiting',
        event,
      ])
      expect(queue.snapshot()).toMatchObject({ buffered: 1, waitingConsumers: 0 })
    })

    it('wins over an abort or closure that comes later', async () => {
      const { clock, queue } = timedQueue({}, { late })
      const controller = new AbortController()
      const aborted = reasonOf(queue.dequeue({ signal: controller.signal, maxWait: '1s' }))
      const closed = reasonOf(queue.dequeue({ maxWait: '1s' }))
      clock.advanceBy(seconds(1))
      controller.abort('stopped')
      queue.close()
      expect(await aborted).toBeInstanceOf(WaitExpiredError)
      expect(await closed).toBeInstanceOf(WaitExpiredError)
    })

    it('never accepts the value of a producer whose maxWait has passed', async () => {
      const { clock, queue } = fullQueue({ late })
      const waiting = reasonOf(queue.enqueue('b', { maxWait: '1s' }))
      clock.advanceBy(seconds(1))
      queue.tryDequeue()
      expect(await waiting).toBeInstanceOf(WaitExpiredError)
      expect(queue.snapshot()).toMatchObject({ buffered: 0, waitingProducers: 0 })
    })
  })
}

it('an abort within maxWait keeps its reason and cancels the timer', async () => {
  const { clock, queue } = timedQueue()
  const controller = new AbortController()
  const waiting = reasonOf(queue.dequeue({ signal: controller.signal, maxWait: '1s' }))
  expect(clock.pendingTimerCount).toBe(1)
  controller.abort('stopped')
  expect(await waiting).toBe('stopped')
  expect(clock.pendingTimerCount).toBe(0)
})
