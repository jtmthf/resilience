import { Duration, MonotonicInstant } from '@resiliencejs/time'
import { createVirtualClock } from '@resiliencejs/time/testing'
import { describe, expect, it } from '@fixture/test-runner'
import { Queue } from '../src/index.js'
import { expiringQueue } from './expiring-queue.js'

const accepted = { kind: 'accepted' }
const full = { kind: 'full' }
const item = (value: string) => ({ kind: 'item', value })
const seconds = (count: number) => Duration.seconds(count)
const lasting = (count: number) => ({ item: { lifetime: seconds(count) } })
const failure = new Error('broken time')
const fail = (): never => {
  throw failure
}

describe('limits that can never take effect', () => {
  const { queue } = expiringQueue()

  it.each<[string, object]>([
    ['a lifetime that is not a duration', { lifetime: 5 }],
    ['text that is not a duration', { lifetime: 'soon' }],
    ['a deadline that is not an instant', { deadline: 5 }],
    ['a deadline on another timeline', { deadline: createVirtualClock().monotonicNow() }],
  ])('%s fails the enqueue', async (...[, limits]) => {
    expect(() => queue.tryEnqueue('a', { item: limits })).toThrow(
      /Duration|duration|Instant|timeline/,
    )
    await expect(queue.enqueue('a', { item: limits })).rejects.toThrow()
    expect(queue.snapshot()).toMatchObject({ buffered: 0 })
  })

  it('are refused by a queue that holds no values', () => {
    const direct = new Queue<string>({ capacity: { count: 0 }, waiters: { producers: 1 } })
    expect(() => direct.tryEnqueue('a', lasting(1))).toThrow(
      new TypeError('item has no effect on a queue that holds no values'),
    )
    expect(direct.tryEnqueue('a', { item: {} })).toEqual(full)
  })

  it('need a time source that can start timers', () => {
    const clock = createVirtualClock()
    const untimed = new Queue<string>({ time: { monotonicNow: () => clock.monotonicNow() } })
    expect(() => untimed.tryEnqueue('a', lasting(1))).toThrow(
      new TypeError('item requires a time source that can start timers'),
    )
    expect(untimed.tryEnqueue('a')).toEqual(accepted)
  })
})

describe('a time source that fails', () => {
  it.each(['monotonicNow', 'schedule'] as const)(
    'in %s fails the enqueue and changes nothing',
    async (part) => {
      const options = { capacity: { count: 1 }, overflow: 'evict-oldest' } as const
      const { clock, time, queue, discards } = expiringQueue(options)
      queue.tryEnqueue('a')
      const working = time[part]
      Object.assign(time, { [part]: fail })
      expect(() => queue.tryEnqueue('b', lasting(1))).toThrow(failure)
      await expect(queue.enqueue('b', lasting(1))).rejects.toBe(failure)
      Object.assign(time, { [part]: working })
      expect(discards).toEqual([])
      expect(clock.pendingTimerCount).toBe(0)
      expect(queue.tryDequeue()).toEqual(item('a'))
    },
  )

  it.each(['monotonicNow', 'schedule'] as const)(
    'in %s fails only the waiting producer whose turn it is',
    async (part) => {
      const { time, queue, types } = expiringQueue({
        capacity: { count: 1 },
        waiters: { producers: 2 },
      })
      queue.tryEnqueue('a')
      const limited = queue.enqueue('b', lasting(1)).catch((error: unknown) => error)
      const unlimited = queue.enqueue('c')
      Object.assign(time, { [part]: fail })
      expect(queue.tryDequeue()).toEqual(item('a'))
      expect(await limited).toBe(failure)
      expect(await unlimited).toEqual(accepted)
      expect(types()).toContain('producer.failed')
      expect(queue.tryDequeue()).toEqual(item('c'))
    },
  )

  it('fails a dequeue that would receive a value, which stays', async () => {
    const { clock, time, queue, discards } = expiringQueue()
    queue.tryEnqueue('a', lasting(1))
    time.monotonicNow = fail
    expect(() => queue.tryDequeue()).toThrow(failure)
    await expect(queue.dequeue()).rejects.toBe(failure)
    time.monotonicNow = () => clock.monotonicNow()
    expect(queue.tryDequeue()).toEqual(item('a'))
    expect(discards).toEqual([])
  })

  it('fails a waiting consumer, and the value stays for others', async () => {
    const { clock, time, queue, types } = expiringQueue()
    const waiting = queue.dequeue().catch((error: unknown) => error)
    let isStarted = false
    time.monotonicNow = () => {
      if (isStarted) throw failure
      isStarted = true
      return clock.monotonicNow()
    }
    expect(queue.tryEnqueue('a', lasting(1))).toEqual(accepted)
    expect(await waiting).toBe(failure)
    expect(types().at(-1)).toBe('consumer.failed')
    time.monotonicNow = () => clock.monotonicNow()
    expect(queue.tryDequeue()).toEqual(item('a'))
  })

  it('on a timer is reported, and the value is still never delivered', () => {
    const { clock, time, queue, events, discards } = expiringQueue()
    queue.tryEnqueue('a', lasting(1))
    time.monotonicNow = fail
    clock.advanceBy(seconds(1))
    expect(events.at(-1)).toMatchObject({ type: 'expiration.failed', error: failure, buffered: 1 })
    time.monotonicNow = () => clock.monotonicNow()
    expect(queue.tryDequeue()).toEqual({ kind: 'empty' })
    expect(discards).toEqual(['a expired'])
  })

  it('to start the next timer is made up for by the next value that expires', () => {
    const { clock, time, queue, types, discards } = expiringQueue()
    queue.tryEnqueue('a', lasting(1))
    queue.tryEnqueue('b', lasting(2))
    time.schedule = fail
    clock.advanceBy(seconds(1))
    expect(discards).toEqual(['a expired'])
    expect(types().at(-1)).toBe('expiration.failed')
    time.schedule = (...timer) => clock.schedule(...timer)
    queue.tryEnqueue('c', lasting(5))
    clock.advanceBy(seconds(1))
    expect(discards).toEqual(['a expired', 'b expired'])
  })

  it('to cancel a timer has no effect, even if it still fires', () => {
    const { clock, time, queue, discards } = expiringQueue()
    time.schedule = (...timer) => {
      clock.schedule(...timer)
      return { cancel: fail }
    }
    queue.tryEnqueue('a', lasting(2))
    queue.tryEnqueue('b', lasting(1))
    expect(queue.tryDequeue()).toEqual(item('a'))
    expect(queue.tryDequeue()).toEqual(item('b'))
    queue.tryEnqueue('c', lasting(3))
    clock.advanceBy(seconds(2))
    expect(discards).toEqual([])
    clock.advanceBy(seconds(1))
    expect(discards).toEqual(['c expired'])
  })

  it('by firing a timer at once fails the enqueue', () => {
    const { time, queue } = expiringQueue()
    time.schedule = (_delay, callback) => {
      callback()
      return { cancel() {} }
    }
    expect(() => queue.tryEnqueue('a', lasting(1))).toThrow(RangeError)
    expect(queue.snapshot()).toMatchObject({ buffered: 0 })
  })

  it('does not keep disposal from discarding every value once', () => {
    const { time, queue, discards } = expiringQueue()
    queue.tryEnqueue('a', lasting(1))
    queue.tryEnqueue('b')
    time.monotonicNow = fail
    queue.dispose()
    expect(discards).toEqual(['a disposed', 'b disposed'])
  })
})

describe('application code that runs during an expiration', () => {
  it('cannot use the queue while the clock is read', () => {
    const { clock, time, queue } = expiringQueue()
    const errors: unknown[] = []
    time.monotonicNow = () => {
      try {
        queue.tryDequeue()
      } catch (error) {
        errors.push(error)
      }
      return clock.monotonicNow()
    }
    expect(queue.tryEnqueue('a', lasting(1))).toEqual(accepted)
    expect(errors).toEqual([new Error('The queue cannot be used while its time source decides')])
  })

  it('can enqueue the value again, which starts another lifetime', () => {
    const { clock } = expiringQueue()
    const discards: string[] = []
    const queue: Queue<string> = new Queue<string>({
      time: clock,
      capacity: { count: 1 },
      onDiscard: (value, reason) => {
        discards.push(`${value} ${reason}`)
        if (discards.length < 3) queue.tryEnqueue(value, lasting(1))
      },
    })
    queue.tryEnqueue('a', lasting(1))
    clock.advanceBy(seconds(5))
    expect(discards).toEqual(['a expired', 'a expired', 'a expired'])
    expect(clock.pendingTimerCount).toBe(0)
  })

  it('can fail to handle a value, which is reported and affects no other', () => {
    const { clock, queue, events } = expiringQueue({ onDiscard: fail })
    queue.tryEnqueue('a', lasting(1))
    queue.tryEnqueue('b', lasting(1))
    clock.advanceBy(seconds(1))
    expect(events.slice(2).map(({ type }) => type)).toEqual([
      'item.expired',
      'discard.failed',
      'item.expired',
      'discard.failed',
    ])
  })

  it('can fail to observe it, which affects nothing', () => {
    const { clock, queue, discards } = expiringQueue({ onEvent: fail })
    queue.tryEnqueue('a', lasting(1))
    clock.advanceBy(seconds(1))
    expect(discards).toEqual(['a expired'])
  })

  it('lets the next producer in if the clock interrupts the first', async () => {
    const { clock, time, queue } = expiringQueue({
      capacity: { weight: 5 },
      weight: ({ length }) => length,
      waiters: { producers: 2 },
    })
    queue.tryEnqueue('abc', lasting(1))
    const controller = new AbortController()
    const heavy = queue.enqueue('abcd', controller).catch((error: unknown) => error)
    const light = queue.enqueue('ab')
    time.monotonicNow = () => {
      controller.abort('stopped')
      return clock.monotonicNow()
    }
    expect(queue.tryEnqueue('x')).toEqual(full)
    expect(await heavy).toBe('stopped')
    expect(await light).toEqual(accepted)
  })

  it('gives nothing to a consumer that the clock interrupts', async () => {
    const { clock, time, queue } = expiringQueue()
    const controller = new AbortController()
    const waiting = queue.dequeue(controller).catch((error: unknown) => error)
    time.monotonicNow = () => {
      controller.abort('stopped')
      return clock.monotonicNow()
    }
    queue.tryEnqueue('a', lasting(1))
    expect(await waiting).toBe('stopped')
    expect(queue.tryDequeue()).toEqual(item('a'))
  })

  it('keeps every value in place while an overflow strategy decides, even if the time passes', async () => {
    const clock = createVirtualClock()
    const discards: string[] = []
    const queue = new Queue<string>({
      time: clock,
      capacity: { count: 1 },
      overflow: ({ buffered }) => {
        clock.advanceBy(seconds(1))
        return { kind: 'evict', entries: buffered }
      },
      onDiscard: (value, reason) => discards.push(`${value} ${reason}`),
    })
    queue.tryEnqueue('a', lasting(1))
    expect(queue.tryEnqueue('b', lasting(1))).toEqual(accepted)
    expect(discards).toEqual(['a overflow'])
    clock.advanceBy(seconds(1))
    await Promise.resolve()
    expect(discards).toEqual(['a overflow', 'b expired'])
  })

  it('removes a value that expired while a priority was found, without another call', async () => {
    const clock = createVirtualClock()
    const discards: string[] = []
    const queue = new Queue<string>({
      time: clock,
      order: {
        priority: (value) => {
          if (value === 'slow') clock.advanceBy(seconds(1))
          return 0
        },
      },
      onDiscard: (value, reason) => discards.push(`${value} ${reason}`),
    })
    queue.tryEnqueue('a', lasting(1))
    queue.tryEnqueue('b', lasting(2))
    queue.tryEnqueue('slow')
    expect(discards).toEqual([])
    await Promise.resolve()
    expect(discards).toEqual(['a expired'])
    clock.advanceBy(seconds(1))
    expect(discards).toEqual(['a expired', 'b expired'])
  })
})

it('a value with a deadline on the timeline of the host expires there', async () => {
  const { promise, resolve } = Promise.withResolvers<string>()
  const queue = new Queue<string>({ onDiscard: (value, reason) => resolve(`${value} ${reason}`) })
  const { systemClock } = await import('@resiliencejs/time/system')
  const now = systemClock.monotonicNow()
  queue.tryEnqueue('a', { item: { deadline: now.add(Duration.milliseconds(2)) } })
  expect(await promise).toBe('a expired')
  expect(MonotonicInstant.compare(systemClock.monotonicNow(), now)).toBe(1)
})
