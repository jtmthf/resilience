import { Duration, type TimerHandle } from '@resiliencejs/time'
import { createVirtualClock } from '@resiliencejs/time/testing'
import { describe, expect, it } from '@fixture/test-runner'
import type { QueueOptions, QueueScheduler } from '../src/index.js'
import { lateScope } from './late-clock.js'
import { changingQueue, delayedQueue, whenReady, type Job } from './scheduled-queue.js'

const accepted = { kind: 'accepted' }
const seconds = (count: number) => Duration.seconds(count)
const failure = new Error('broken')
const fail = (): never => {
  throw failure
}

describe('a scheduler that interrupts a waiting producer', () => {
  /** A queue with space that only the second producer can use, once the first has left. */
  function blockedQueue() {
    const parts = changingQueue({
      capacity: { weight: 10 },
      weight: ({ after = 1 }) => after,
      waiters: { producers: 2 },
    })
    const { queue } = parts
    queue.tryEnqueue({ name: 'a', after: 5 })
    const controller = new AbortController()
    const heavy = queue.enqueue({ name: 'heavy', after: 10 }, { signal: controller.signal })
    const light = queue.enqueue({ name: 'light', after: 4 })
    const abort = (schedule: QueueScheduler<Job>): QueueScheduler<Job> => {
      return (view) => {
        controller.abort('stopped')
        return schedule(view)
      }
    }
    return { ...parts, heavy, light, abort }
  }

  it('lets the next one in after a wake-up', async () => {
    const { clock, queue, current, heavy, light, abort } = blockedQueue()
    void queue.dequeue()
    current.schedule = abort(() => ({ kind: 'wait' }))
    clock.advanceBy(seconds(5))
    await expect(heavy).rejects.toBe('stopped')
    expect(queue.snapshot()).toMatchObject({ buffered: 2, waitingProducers: 0 })
    expect(await light).toEqual(accepted)
  })

  it.each<[string, QueueScheduler<Job>]>([
    ['selects nothing', () => ({ kind: 'wait' })],
    ['fails', fail],
  ])('lets the next one in if an immediate dequeue %s', async (...[, schedule]) => {
    const { queue, current, heavy, light, abort } = blockedQueue()
    current.schedule = abort(schedule)
    try {
      expect(queue.tryDequeue()).toEqual({ kind: 'empty' })
    } catch (error) {
      expect(error).toBe(failure)
    }
    await expect(heavy).rejects.toBe('stopped')
    expect(queue.snapshot()).toMatchObject({ buffered: 2, waitingProducers: 0 })
    expect(await light).toEqual(accepted)
  })
})

describe('an iterator that its scheduler leaves', () => {
  it('receives nothing, even if its clock used the queue as it started to wait', async () => {
    let onRead = () => {}
    const { queue, current } = changingQueue()
    const { scope } = lateScope(() => onRead())
    queue.tryEnqueue({ name: 'a' })
    const iterator = queue.items({ scope })
    current.schedule = () => {
      // The first decision is made. A change while the call starts to wait asks for another.
      onRead = () => {
        onRead = () => {}
        queue.tryEnqueue({ name: 'b' })
        current.schedule = () => {
          void iterator.return()
          return { kind: 'wait' }
        }
      }
      return { kind: 'wait' }
    }
    const next = iterator.next()
    expect(await next).toEqual({ done: true, value: undefined })
    current.schedule = whenReady
    expect(queue.snapshot()).toMatchObject({ buffered: 2, waitingConsumers: 0 })
  })
})

describe('a time source that fails', () => {
  function brokenTimers(options: QueueOptions<Job> = {}) {
    const clock = createVirtualClock()
    const timers: { schedule: () => TimerHandle } = { schedule: fail }
    const time = { monotonicNow: () => clock.monotonicNow(), schedule: () => timers.schedule() }
    return { timers, ...delayedQueue({ time, ...options }) }
  }

  it('fails the enqueue whose wake-up cannot be started', async () => {
    const { queue } = brokenTimers()
    const delivery = queue.dequeue()
    expect(() => queue.tryEnqueue({ name: 'a', after: 1 })).toThrow(failure)
    await expect(queue.enqueue({ name: 'a', after: 1 })).rejects.toBe(failure)
    expect(queue.snapshot()).toMatchObject({ buffered: 0, waitingConsumers: 1, failed: false })
    expect(queue.tryEnqueue({ name: 'b', after: 0 })).toEqual(accepted)
    expect(await delivery).toMatchObject({ value: { name: 'b' } })
  })

  it('cannot undo or prevent a change by failing to cancel a timer', async () => {
    const discarded: string[] = []
    const { queue, timers } = brokenTimers({
      capacity: { count: 1 },
      overflow: 'evict-oldest',
      onDiscard: ({ name }) => discarded.push(name),
    })
    timers.schedule = () => ({ cancel: fail })
    const controller = new AbortController()
    const interrupted = queue.dequeue({ signal: controller.signal })
    queue.tryEnqueue({ name: 'a', after: 1 })
    expect(queue.tryEnqueue({ name: 'b', after: 1 })).toEqual(accepted)
    expect(discarded).toEqual(['a'])
    controller.abort('stopped')
    await expect(interrupted).rejects.toBe('stopped')
    const delivery = queue.dequeue()
    queue.close()
    queue.dispose()
    await expect(delivery).rejects.toMatchObject({ code: 'ERR_CLOSED' })
    expect(discarded).toEqual(['a', 'b'])
  })

  it('refuses queue changes while cancelling the previous wake-up', async () => {
    const { queue, timers } = brokenTimers({
      capacity: { count: 1 },
      overflow: ({ buffered }) => ({ kind: 'evict', entries: buffered }),
    })
    const reentry: unknown[] = []
    timers.schedule = () => ({
      cancel() {
        try {
          queue.tryEnqueue({ name: 'intruder' })
        } catch (error) {
          reentry.push(error)
        }
      },
    })
    const delivery = queue.dequeue()
    queue.tryEnqueue({ name: 'a', after: 1 })
    queue.tryEnqueue({ name: 'b', after: 0 })
    expect(await delivery).toMatchObject({ value: { name: 'b' } })
    expect(reentry).toEqual([new Error('The queue cannot be used while its scheduler decides')])
    expect(queue.snapshot()).toMatchObject({ buffered: 0, waitingConsumers: 0 })
  })

  it('does not need a timer if the scheduler interrupted the only consumer', async () => {
    const controller = new AbortController()
    const { queue } = brokenTimers({
      order: {
        schedule(view) {
          controller.abort('stopped')
          return whenReady(view)
        },
      },
    })
    const delivery = queue.dequeue({ signal: controller.signal })
    expect(queue.tryEnqueue({ name: 'a', after: 1 })).toEqual(accepted)
    await expect(delivery).rejects.toBe('stopped')
    expect(queue.snapshot()).toMatchObject({ buffered: 1, waitingConsumers: 0, failed: false })
  })

  it('keeps an interrupted enqueue from replacing an owned item', async () => {
    const controller = new AbortController()
    const discarded: string[] = []
    const { queue, current } = changingQueue({
      capacity: { count: 1 },
      overflow: 'evict-oldest',
      onDiscard: ({ name }) => discarded.push(name),
    })
    queue.tryEnqueue({ name: 'a', after: 1 })
    const delivery = queue.dequeue()
    current.schedule = (view) => {
      controller.abort('stopped')
      return whenReady(view)
    }
    await expect(
      queue.enqueue({ name: 'b', after: 2 }, { signal: controller.signal }),
    ).rejects.toBe('stopped')
    expect(discarded).toEqual([])
    queue.dispose()
    await expect(delivery).rejects.toMatchObject({ code: 'ERR_CLOSED' })
    expect(discarded).toEqual(['a'])
  })

  it('makes space available when cancelling an idle timer interrupts the head producer', async () => {
    const head = new AbortController()
    const consumer = new AbortController()
    const { queue, timers } = brokenTimers({
      capacity: { weight: 10 },
      weight: ({ after = 1 }) => after,
      waiters: { producers: 2 },
    })
    timers.schedule = () => ({ cancel: () => head.abort('head stopped') })
    queue.tryEnqueue({ name: 'a', after: 5 })
    const heavy = queue.enqueue({ name: 'heavy', after: 10 }, { signal: head.signal })
    const light = queue.enqueue({ name: 'light', after: 4 })
    const delivery = queue.dequeue({ signal: consumer.signal })
    consumer.abort('consumer stopped')
    await expect(heavy).rejects.toBe('head stopped')
    await expect(delivery).rejects.toBe('consumer stopped')
    expect(queue.snapshot()).toMatchObject({ buffered: 2, waitingProducers: 0 })
    expect(await light).toEqual(accepted)
  })

  it('can interrupt the last consumer while it starts a timer, which is then cancelled', async () => {
    const { queue, timers } = brokenTimers()
    let cancelled = 0
    const controller = new AbortController()
    const interruptAs = (interrupt: () => void) => () => {
      interrupt()
      return {
        cancel() {
          cancelled++
        },
      }
    }
    const delivery = queue.dequeue({ signal: controller.signal })
    timers.schedule = interruptAs(() => controller.abort('stopped'))
    expect(queue.tryEnqueue({ name: 'a', after: 1 })).toEqual(accepted)
    await expect(delivery).rejects.toBe('stopped')
    const iterator = queue.items()
    timers.schedule = interruptAs(() => void iterator.return())
    expect(await iterator.next()).toEqual({ done: true, value: undefined })
    expect(cancelled).toBe(2)
    expect(queue.snapshot()).toMatchObject({ buffered: 1, waitingConsumers: 0, failed: false })
  })
})

describe('interruption checks during scheduled enqueue', () => {
  it.each([false, true])(
    'processes wake-ups that fire during the check (interrupted: %s)',
    async (abort) => {
      const { clock, queue } = delayedQueue()
      const controller = new AbortController()
      let reads = 0
      const delivery = queue.dequeue()
      if (abort) queue.tryEnqueue({ name: 'a', after: 1 })
      const producer = queue.enqueue(
        { name: abort ? 'b' : 'a', after: 1 },
        {
          get signal() {
            if (++reads === 2) {
              clock.advanceBy(seconds(1))
              if (abort) controller.abort('stopped')
            }
            return controller.signal
          },
        },
      )
      if (abort) await expect(producer).rejects.toBe('stopped')
      else await expect(producer).resolves.toEqual(accepted)
      expect(queue.snapshot()).toMatchObject({ buffered: 0, waitingConsumers: 0 })
      await expect(delivery).resolves.toMatchObject({ value: { name: 'a' } })
    },
  )

  it('leaves the value with a waiting producer whose deadline passes during placement', async () => {
    const { scope, expire } = lateScope()
    const clock = createVirtualClock()
    let placing = false
    const { queue } = delayedQueue(
      {
        capacity: { count: 1 },
        time: {
          monotonicNow() {
            if (placing) expire()
            return clock.monotonicNow()
          },
          schedule: (delay, callback) => clock.schedule(delay, callback),
        },
      },
      (view) => {
        placing = true
        return whenReady(view)
      },
    )
    queue.tryEnqueue({ name: 'a', after: 0 })
    const producer = queue.enqueue({ name: 'b' }, { scope })
    expect(queue.tryDequeue()).toMatchObject({ value: { name: 'a' } })
    await expect(producer).rejects.toBe(scope.cancellation?.reason)
    expect(queue.snapshot()).toMatchObject({ buffered: 0, waitingProducers: 0 })
  })
})
