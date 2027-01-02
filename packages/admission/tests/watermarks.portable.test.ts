import { describe, expect, it } from '@fixture/test-runner'
import { Duration } from '@resiliencejs/time'
import { Queue, type QueueEvent, type QueueOptions } from '../src/index.js'
import { changingQueue } from './scheduled-queue.js'

const accepted = { kind: 'accepted' }

/** A queue whose values weigh as much as they are long. */
function markedQueue(options: QueueOptions<string>) {
  const events: QueueEvent[] = []
  const queue = new Queue<string>({
    weight: ({ length }) => length,
    onEvent: (event) => events.push(event),
    ...options,
  })
  return {
    queue,
    isPaused: () => queue.snapshot().intakePaused,
    /** What happened to intake, with the number of buffered values. */
    turns: () =>
      events.flatMap(({ type, buffered }) =>
        type === 'intake.paused' || type === 'intake.resumed' ? [`${type} ${buffered}`] : [],
      ),
  }
}

describe('watermarks', () => {
  it('pause intake at the high mark until the queue is down to the low one', async () => {
    const { queue, isPaused, turns } = markedQueue({ watermarks: { count: { high: 3, low: 1 } } })
    for (const value of ['a', 'b']) queue.tryEnqueue(value)
    expect(isPaused()).toBe(false)
    await queue.whenReady()
    queue.tryEnqueue('c')
    expect(isPaused()).toBe(true)
    const ready = queue.whenReady()
    queue.tryDequeue()
    expect(queue.snapshot()).toMatchObject({ intakePaused: true, waitingForReadiness: 1 })
    queue.tryDequeue()
    expect(queue.snapshot()).toMatchObject({ intakePaused: false, waitingForReadiness: 0 })
    await ready
    // Between the marks, intake stays as it was.
    queue.tryEnqueue('d')
    expect(isPaused()).toBe(false)
    expect(turns()).toEqual(['intake.paused 3', 'intake.resumed 1'])
  })

  it('pause at either high mark and resume once both levels are low', () => {
    const { queue, isPaused, turns } = markedQueue({
      watermarks: { count: { high: 4, low: 2 }, weight: { high: 10, low: 3 } },
    })
    for (const value of ['eight---', 'a', 'b']) queue.tryEnqueue(value)
    expect(isPaused()).toBe(true)
    queue.tryDequeue()
    expect(isPaused()).toBe(false)
    for (const value of ['c', 'd']) queue.tryEnqueue(value)
    expect(isPaused()).toBe(true)
    queue.tryEnqueue('five-')
    for (const _ of ['a', 'b', 'c']) queue.tryDequeue()
    // Two values are few enough, but they are too heavy.
    expect(queue.snapshot()).toMatchObject({ buffered: 2, bufferedWeight: 6, intakePaused: true })
    for (const _ of ['d', 'five-']) queue.tryDequeue()
    expect(turns()).toEqual([
      'intake.paused 3',
      'intake.resumed 2',
      'intake.paused 4',
      'intake.resumed 0',
    ])
  })

  it('refuse nothing. Only the capacity does', () => {
    const { queue } = markedQueue({
      capacity: { count: 4 },
      watermarks: { count: { high: 2, low: 0 } },
    })
    for (const value of ['a', 'b', 'c', 'd']) expect(queue.tryEnqueue(value)).toEqual(accepted)
    expect(queue.tryEnqueue('e')).toEqual({ kind: 'full' })
  })

  it('do not resume while producers that wait refill the queue', async () => {
    const { queue, turns } = markedQueue({
      capacity: { count: 2 },
      watermarks: { count: { high: 2, low: 1 } },
    })
    for (const value of ['a', 'b']) queue.tryEnqueue(value)
    const producer = queue.enqueue('c')
    queue.tryDequeue()
    expect(await producer).toEqual(accepted)
    expect(turns()).toEqual(['intake.paused 2'])
  })

  it('see an eviction as one change', () => {
    const { queue, turns } = markedQueue({
      capacity: { count: 1 },
      overflow: 'evict-oldest',
      watermarks: { count: { high: 1, low: 0 } },
    })
    for (const value of ['a', 'b', 'c']) queue.tryEnqueue(value)
    expect(turns()).toEqual(['intake.paused 1'])
  })

  it('ignore a value that goes straight to a waiting consumer', async () => {
    const { queue, turns } = markedQueue({ watermarks: { count: { high: 1, low: 0 } } })
    const delivery = queue.dequeue()
    queue.tryEnqueue('a')
    await delivery
    expect(turns()).toEqual([])
  })

  it('work again after each of many crossings', async () => {
    const { queue, turns } = markedQueue({ watermarks: { count: { high: 3, low: 1 } } })
    for (let round = 0; round < 100; round++) {
      while (!queue.snapshot().intakePaused) queue.tryEnqueue('a')
      const waits = [queue.whenReady(), queue.whenReady()]
      while (queue.snapshot().intakePaused) queue.tryDequeue()
      await Promise.all(waits)
      expect(queue.snapshot()).toMatchObject({ buffered: 1, waitingForReadiness: 0 })
    }
    expect(turns()).toHaveLength(200)
  })

  it('no longer apply once the queue is closed', () => {
    const { queue, turns } = markedQueue({ watermarks: { count: { high: 1, low: 0 } } })
    queue.tryEnqueue('a')
    queue.close()
    queue.tryDequeue()
    expect(turns()).toEqual(['intake.paused 1'])
    expect(queue.snapshot()).toMatchObject({ buffered: 0, closed: true, intakePaused: true })
  })

  it('no longer apply once the scheduler failed for good', async () => {
    const { clock, queue, current, types } = changingQueue({
      watermarks: { count: { high: 1, low: 0 } },
    })
    queue.tryEnqueue({ name: 'a', after: 1 }, { item: { lifetime: '2s' } })
    const delivery = queue.dequeue()
    current.schedule = () => {
      throw new Error('broken')
    }
    clock.advanceBy(Duration.seconds(1))
    await expect(delivery).rejects.toThrow('broken')
    clock.advanceBy(Duration.seconds(1))
    expect(queue.snapshot()).toMatchObject({ buffered: 0, failed: true, intakePaused: true })
    expect(types()).not.toContain('intake.resumed')
  })

  it('stop an observer that fills the queue at once, before it hears of the pause', () => {
    let next = 0
    const pump = () => {
      while (!queue.snapshot().intakePaused && next < 10) queue.tryEnqueue(next++)
    }
    const queue: Queue<number> = new Queue<number>({
      watermarks: { count: { high: 4, low: 1 } },
      onEvent: ({ type }) => {
        if (type === 'intake.resumed') pump()
      },
    })
    pump()
    expect(queue.snapshot()).toMatchObject({ buffered: 4, intakePaused: true })
    const taken: unknown[] = []
    for (let each = queue.tryDequeue(); each.kind === 'item'; each = queue.tryDequeue()) {
      taken.push(each.value)
      expect(queue.snapshot().buffered).toBeLessThanOrEqual(4)
    }
    expect(taken).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9])
  })

  it('apply to a call that an observer makes before the queue has reported them', async () => {
    let ready: Promise<void> | undefined
    const queue: Queue<string> = new Queue<string>({
      watermarks: { count: { high: 1, low: 0 } },
      onEvent: ({ type }) => {
        if (type === 'item.enqueued') ready = queue.whenReady()
      },
    })
    queue.tryEnqueue('a')
    expect(queue.snapshot()).toMatchObject({ waitingForReadiness: 1, intakePaused: true })
    queue.tryDequeue()
    await ready
  })

  it.each([
    ['no mark', {}, TypeError],
    ['equal marks', { count: { high: 2, low: 2 } }, RangeError],
    ['marks in the wrong order', { count: { high: 1, low: 2 } }, RangeError],
    ['a high mark of zero', { weight: { high: 0, low: 0 } }, RangeError],
    ['a negative low mark', { weight: { high: 2, low: -1 } }, RangeError],
    ['a fraction', { count: { high: 2.5, low: 1 } }, RangeError],
    ['a count beyond the capacity', { count: { high: 6, low: 1 } }, RangeError],
    ['a weight beyond the capacity', { weight: { high: 11, low: 1 } }, RangeError],
    ['only a high mark', { count: { high: 2 } }, TypeError],
  ] as const)('refuse %s', (...[, watermarks, error]) => {
    const capacity = { count: 5, weight: 10 }
    // Some of these have the wrong type on purpose.
    const options = { capacity, watermarks } as QueueOptions<string>
    expect(() => new Queue<string>(options)).toThrow(error)
  })

  it.each([
    [{ count: 5 }, { weight: { high: 6, low: 1 } }],
    [{ weight: 5 }, { count: { high: 6, low: 1 } }],
  ] as const)('refuse marks that a capacity of %j keeps out of reach', (capacity, watermarks) => {
    const waiters = { producers: 1 }
    expect(() => new Queue<string>({ capacity, waiters, watermarks })).toThrow(RangeError)
  })

  it('are invalid for a queue that holds nothing', () => {
    const options: QueueOptions<string> = {
      capacity: { count: 0 },
      waiters: { producers: 1 },
      watermarks: { count: { high: 1, low: 0 } },
    }
    expect(() => new Queue<string>(options)).toThrow(TypeError)
  })
})
