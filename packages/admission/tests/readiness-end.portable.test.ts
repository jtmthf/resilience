import { createCancellationScope, DeadlineExceededError } from '@resiliencejs/cancellation'
import { ClosedError } from '@resiliencejs/sync'
import { Deadline, Duration } from '@resiliencejs/time'
import { describe, expect, it } from '@fixture/test-runner'
import { Queue, WaitExpiredError, type QueueEvent } from '../src/index.js'
import { expiringQueue } from './expiring-queue.js'
import { hasEnded } from './has-ended.js'
import { lateScope } from './late-clock.js'
import { changingQueue } from './scheduled-queue.js'

const reasonOf = (wait: Promise<unknown>) =>
  wait.then(
    () => 'fulfilled',
    (error: unknown) => error,
  )

/** One that is full with a single value. */
function fullQueue({ late = false } = {}) {
  const parts = expiringQueue({ capacity: { count: 1 }, waiters: { producers: 3 } }, { late })
  parts.queue.tryEnqueue('a')
  return parts
}

describe('a wait for readiness', () => {
  it('ends with the reason of an interruption and is forgotten', async () => {
    const { queue, types } = fullQueue()
    const controller = new AbortController()
    const wait = reasonOf(queue.whenReady({ signal: controller.signal }))
    controller.abort('stop')
    expect(queue.snapshot()).toMatchObject({ waitingForReadiness: 0 })
    expect(await wait).toBe('stop')
    queue.tryDequeue()
    expect(types().slice(1)).toEqual([
      'readiness.waiting',
      'readiness.interrupted',
      'item.dequeued',
    ])
  })

  it('does not start once interrupted, even if the queue is ready', async () => {
    const queue = new Queue<string>()
    expect(await reasonOf(queue.whenReady({ signal: AbortSignal.abort('stop') }))).toBe('stop')
  })

  it('stays fulfilled if it is interrupted before its caller resumes', async () => {
    const { queue } = fullQueue()
    const controller = new AbortController()
    const wait = queue.whenReady({ signal: controller.signal })
    queue.tryDequeue()
    controller.abort()
    await wait
  })

  it('ends with maxWait or the deadline of its scope', async () => {
    const { clock, queue, types } = fullQueue()
    const scope = createCancellationScope({
      deadline: Deadline.after(Duration.seconds(1), clock),
      time: clock,
    })
    const inherited = reasonOf(queue.whenReady({ scope, maxWait: '1s' }))
    const own = reasonOf(queue.whenReady({ maxWait: '1s' }))
    clock.advanceBy(Duration.seconds(1))
    expect(await inherited).toBeInstanceOf(DeadlineExceededError)
    expect(await own).toBeInstanceOf(WaitExpiredError)
    expect(types().slice(-2).toSorted()).toEqual(['readiness.expired', 'readiness.interrupted'])
    expect(queue.snapshot()).toMatchObject({ waitingForReadiness: 0 })
    expect(clock.pendingTimerCount).toBe(0)
  })

  it('does not wait with a maxWait of zero', async () => {
    const { queue, types } = fullQueue()
    expect(await reasonOf(queue.whenReady({ maxWait: Duration.zero }))).toBeInstanceOf(
      WaitExpiredError,
    )
    expect(types().slice(1)).toEqual(['readiness.expired'])
    queue.tryDequeue()
    await queue.whenReady({ maxWait: Duration.zero })
  })

  it.each(['close', 'dispose'] as const)('ends when %s() is called', async (end) => {
    const { queue, types } = fullQueue()
    const wait = reasonOf(queue.whenReady())
    queue[end]()
    expect(await wait).toBeInstanceOf(ClosedError)
    expect(await reasonOf(queue.whenReady())).toBeInstanceOf(ClosedError)
    expect(queue.snapshot()).toMatchObject({ waitingForReadiness: 0 })
    expect(types()).toContain('readiness.closed')
    expect(types()).not.toContain('readiness.reached')
  })

  it('ends by a deadline that passed before the queue was ready, even if its timer is late', async () => {
    const { queue } = fullQueue()
    const { scope, expire } = lateScope()
    const overdue = reasonOf(queue.whenReady({ scope }))
    const next = queue.whenReady()
    expire()
    queue.tryDequeue()
    expect(await overdue).toBeInstanceOf(DeadlineExceededError)
    await next
  })

  it('goes on if a listener takes the space just before its caller is told', async () => {
    const { queue } = fullQueue()
    const { scope, expire } = lateScope()
    scope.signal.addEventListener('abort', () => queue.tryEnqueue('b'))
    const overdue = reasonOf(queue.whenReady({ scope }))
    const next = queue.whenReady()
    expire()
    queue.tryDequeue()
    expect(await overdue).toBeInstanceOf(DeadlineExceededError)
    expect(queue.snapshot()).toMatchObject({ buffered: 1, waitingForReadiness: 1 })
    expect(await hasEnded(next)).toBe(false)
    queue.tryDequeue()
    await next
  })

  it('tells one that began while the others were told', async () => {
    let late: Promise<void> | undefined
    const queue: Queue<string> = new Queue<string>({
      capacity: { count: 1 },
      onEvent: ({ type }) => {
        if (type !== 'readiness.reached' || late !== undefined) return
        queue.tryEnqueue('b')
        late = queue.whenReady()
      },
    })
    queue.tryEnqueue('a')
    const [first, second] = [queue.whenReady(), queue.whenReady()]
    queue.tryDequeue()
    await first
    expect(queue.snapshot()).toMatchObject({ buffered: 1, waitingForReadiness: 2 })
    queue.tryDequeue()
    await Promise.all([second, late])
  })

  it('is told of space that an expired value leaves', async () => {
    const { clock, queue } = expiringQueue({ capacity: { count: 1 } })
    queue.tryEnqueue('a', { item: { lifetime: '1s' } })
    const wait = queue.whenReady()
    clock.advanceBy(Duration.seconds(1))
    await wait
  })

  it('does not start because of an expired value whose timer is late', async () => {
    const { clock, queue, discards } = expiringQueue(
      { capacity: { count: 2 }, watermarks: { count: { high: 1, low: 0 } } },
      { late: true },
    )
    queue.tryEnqueue('a', { item: { lifetime: '1s' } })
    clock.advanceBy(Duration.seconds(1))
    await queue.whenReady({ maxWait: Duration.zero })
    expect(discards).toEqual(['a expired'])
  })

  it('fails if the time source does', async () => {
    const { queue, time } = expiringQueue({ capacity: { count: 1 } })
    queue.tryEnqueue('a', { item: { lifetime: '1s' } })
    time.monotonicNow = () => {
      throw new Error('broken')
    }
    await expect(queue.whenReady()).rejects.toThrow('broken')
    expect(queue.snapshot()).toMatchObject({ buffered: 1, waitingForReadiness: 0 })
  })

  it('ends if the scheduler fails for good', async () => {
    const { clock, queue, current, types } = changingQueue({
      capacity: { count: 1 },
      waiters: { producers: 0 },
    })
    queue.tryEnqueue({ name: 'a', after: 1 })
    const delivery = reasonOf(queue.dequeue())
    const wait = reasonOf(queue.whenReady())
    const failure = new Error('broken')
    current.schedule = () => {
      throw failure
    }
    clock.advanceBy(Duration.seconds(1))
    expect(await wait).toBe(failure)
    expect(await delivery).toBe(failure)
    expect(await reasonOf(queue.whenReady())).toBe(failure)
    expect(types()).toContain('readiness.failed')
    expect(queue.snapshot()).toMatchObject({ failed: true, waitingForReadiness: 0 })
  })

  it('is told if the scheduler interrupts the only producer ahead', async () => {
    const controller = new AbortController()
    const { queue, current } = changingQueue({
      capacity: { weight: 3 },
      waiters: { producers: 1 },
      weight: ({ name }) => name.length,
    })
    queue.tryEnqueue({ name: 'ab' })
    queue.enqueue({ name: 'cd' }, { signal: controller.signal }).catch(() => {})
    const wait = queue.whenReady()
    current.schedule = () => {
      controller.abort()
      return { kind: 'wait' }
    }
    expect(queue.tryDequeue()).toEqual({ kind: 'empty' })
    await wait
  })

  it.each(['producer', 'readiness'] as const)(
    'is told if the clock interrupts the producer ahead after values expired, like a %s',
    async (side) => {
      const { clock, queue, time } = expiringQueue({
        capacity: { weight: 10 },
        waiters: { producers: 2 },
        weight: ({ length }) => length,
      })
      queue.tryEnqueue('a', { item: { lifetime: '1s' } })
      queue.tryEnqueue('bbbb', { item: { lifetime: '5s' } })
      queue.tryEnqueue('cccc')
      const controller = new AbortController()
      queue.enqueue('ddddddddd', { signal: controller.signal }).catch(() => {})
      const behind = side === 'producer' ? queue.enqueue('e') : queue.whenReady()
      let reads = 0
      time.monotonicNow = () => {
        // The first reading finds what has expired, and the second starts the next timer.
        if (++reads === 2) controller.abort()
        return clock.monotonicNow()
      }
      clock.advanceBy(Duration.seconds(1))
      expect(queue.snapshot()).toMatchObject({ waitingProducers: 0, waitingForReadiness: 0 })
      await behind
    },
  )

  it('cannot start while the order decides', async () => {
    let wait: Promise<unknown> | undefined
    const queue: Queue<string> = new Queue<string>({
      order: {
        priority: () => {
          wait = reasonOf(queue.whenReady())
          return 0
        },
      },
    })
    queue.tryEnqueue('a')
    expect(await wait).toMatchObject({
      message: 'The queue cannot be used while its order decides',
    })
  })

  it('is not ready for a consumer that left a queue without a buffer', async () => {
    const queue = new Queue<string>({ capacity: { count: 0 }, waiters: { producers: 0 } })
    const consumer = queue.items()
    void consumer.next()
    await queue.whenReady()
    await consumer.return()
    await expect(queue.whenReady({ maxWait: Duration.zero })).rejects.toThrow(WaitExpiredError)
  })
})

it('reports pauses and waits with the state they left, whatever the observer does', async () => {
  const events: QueueEvent[] = []
  const queue = new Queue<string>({
    watermarks: { count: { high: 2, low: 0 } },
    onEvent: (event) => {
      events.push(event)
      throw new Error('broken observer')
    },
  })
  for (const value of ['a', 'b']) queue.tryEnqueue(value)
  const wait = queue.whenReady()
  for (const _ of ['a', 'b']) queue.tryDequeue()
  await wait
  expect(
    events.map(({ type, buffered, intakePaused, waitingForReadiness }) => [
      type,
      buffered,
      intakePaused,
      waitingForReadiness,
    ]),
  ).toEqual([
    ['item.enqueued', 1, false, 0],
    ['item.enqueued', 2, true, 0],
    ['intake.paused', 2, true, 0],
    ['readiness.waiting', 2, true, 1],
    ['item.dequeued', 1, true, 1],
    ['item.dequeued', 0, false, 1],
    ['intake.resumed', 0, false, 1],
    ['readiness.reached', 0, false, 0],
  ])
})
