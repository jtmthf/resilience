import { ClosedError } from '@resiliencejs/sync'
import { describe, expect, it } from '@fixture/test-runner'
import { Queue } from '../src/index.js'

const accepted = { kind: 'accepted' }
const full = { kind: 'full' }

describe('the capacity of a queue', () => {
  it('limits how many values it holds', () => {
    const queue = new Queue<string>({ capacity: { count: 2 } })
    expect(['a', 'b', 'c'].map((value) => queue.tryEnqueue(value))).toEqual([
      accepted,
      accepted,
      full,
    ])
    expect(queue.tryDequeue()).toEqual({ kind: 'item', value: 'a' })
    expect(queue.tryEnqueue('d')).toEqual(accepted)
    expect(queue.tryEnqueue('e')).toEqual(full)
    expect(queue.tryDequeue()).toEqual({ kind: 'item', value: 'b' })
    expect(queue.tryDequeue()).toEqual({ kind: 'item', value: 'd' })
  })

  it('limits how much its values weigh together', () => {
    const queue = new Queue<number>({
      capacity: { weight: 5 },
      weight: (value) => value,
      waiters: { producers: 0 },
    })
    expect([3, 3, 2, 1].map((value) => queue.tryEnqueue(value))).toEqual([
      accepted,
      full,
      accepted,
      full,
    ])
    expect(queue.snapshot()).toMatchObject({ buffered: 2, bufferedWeight: 5 })
    queue.tryDequeue()
    expect(queue.snapshot()).toMatchObject({ buffered: 1, bufferedWeight: 2 })
    expect(queue.tryEnqueue(3)).toEqual(accepted)
  })

  it('applies both limits when it has both', () => {
    const queue = new Queue<number>({
      capacity: { count: 2, weight: 5 },
      weight: (value) => value,
    })
    queue.tryEnqueue(4)
    expect(queue.tryEnqueue(2)).toEqual(full)
    expect(queue.tryEnqueue(1)).toEqual(accepted)
    queue.tryDequeue()
    expect(queue.tryEnqueue(1)).toEqual(accepted)
    expect(queue.snapshot()).toMatchObject({ buffered: 2, bufferedWeight: 2 })
    expect(queue.tryEnqueue(1)).toEqual(full)
  })

  it('counts a value as one unit of weight by default', () => {
    const queue = new Queue<string>({ capacity: { weight: 2 }, waiters: { producers: 0 } })
    expect(['a', 'b', 'c'].map((value) => queue.tryEnqueue(value))).toEqual([
      accepted,
      accepted,
      full,
    ])
  })

  it('leaves room for a value that goes straight to a waiting consumer', async () => {
    const queue = new Queue<string>({ capacity: { count: 1 } })
    const waiting = queue.dequeue()
    expect(queue.tryEnqueue('a')).toEqual(accepted)
    expect(queue.tryEnqueue('b')).toEqual(accepted)
    expect(await waiting).toEqual({ kind: 'item', value: 'a' })
  })

  it('refuses at once a value that could never fit, even if the queue is empty', async () => {
    const queue = new Queue<number>({ capacity: { count: 3, weight: 5 }, weight: (value) => value })
    expect(() => queue.tryEnqueue(6)).toThrow(RangeError)
    await expect(queue.enqueue(6)).rejects.toBeInstanceOf(RangeError)
    expect(queue.snapshot()).toMatchObject({ buffered: 0, bufferedWeight: 0, waitingProducers: 0 })
  })

  it.each([0, -1, 1.5, NaN, Infinity])('refuses a value that weighs %d', async (weight) => {
    const queue = new Queue<string>({ weight: () => weight })
    expect(() => queue.tryEnqueue('a')).toThrow(RangeError)
    await expect(queue.enqueue('a')).rejects.toBeInstanceOf(RangeError)
    expect(queue.tryDequeue()).toEqual({ kind: 'empty' })
  })

  it('weighs each value once and passes on the error of a weight function that throws', async () => {
    const failure = new Error('no weight')
    const weighed: string[] = []
    const queue = new Queue<string>({
      weight: (value) => {
        weighed.push(value)
        if (value === 'bad') throw failure
        return 1
      },
    })
    await queue.enqueue('a')
    queue.tryDequeue()
    expect(weighed).toEqual(['a'])
    expect(() => queue.tryEnqueue('bad')).toThrow(failure)
    await expect(queue.enqueue('bad')).rejects.toBe(failure)
    expect(queue.snapshot()).toMatchObject({ buffered: 0, bufferedWeight: 0 })
  })

  it('forgets the weight of values that left, even if it was too large to add up exactly', () => {
    const queue = new Queue<number>({ weight: (value) => value })
    queue.tryEnqueue(Number.MAX_SAFE_INTEGER)
    queue.tryEnqueue(2)
    queue.tryDequeue()
    queue.tryDequeue()
    expect(queue.snapshot()).toMatchObject({ buffered: 0, bufferedWeight: 0 })
  })

  it('applies a closure that the weight function makes', () => {
    const queue: Queue<string> = new Queue<string>({
      weight: () => {
        queue.close()
        return 1
      },
    })
    expect(() => queue.tryEnqueue('a')).toThrow(ClosedError)
    expect(queue.snapshot().buffered).toBe(0)
  })

  it('still refuses values once closed, whether or not it is full', () => {
    const queue = new Queue<string>({ capacity: { count: 1 } })
    queue.tryEnqueue('a')
    queue.close()
    expect(() => queue.tryEnqueue('b')).toThrow(ClosedError)
  })
})

describe('the options that bound a queue', () => {
  it.each([
    { capacity: { count: -1 } },
    { capacity: { count: 1.5 } },
    { capacity: { count: Infinity } },
    { capacity: { count: 1, weight: 0 } },
    { capacity: { count: 1 }, waiters: { producers: -1 } },
    { waiters: { consumers: NaN } },
  ])('must be safe integers in range: %j', (options) => {
    expect(() => new Queue(options)).toThrow(RangeError)
  })

  it('must name a limit and use a function for weights', () => {
    const invalid = [{ capacity: {} }, { capacity: 5 }, { weight: 2 }]
    for (const options of invalid) {
      expect(() => new Queue(options as unknown as { weight: () => number })).toThrow(TypeError)
    }
  })

  it('must not limit producers of a queue that never fills', () => {
    expect(() => new Queue({ waiters: { producers: 3 } })).toThrow(/capacity/)
  })

  it('must say how many producers may wait if only weight is limited', () => {
    expect(() => new Queue({ capacity: { weight: 5 } })).toThrow(/producers/)
    expect(() => new Queue({ capacity: { weight: 5 }, waiters: { consumers: 1 } })).toThrow(
      TypeError,
    )
    expect(new Queue({ capacity: { weight: 5 }, waiters: { producers: 0 } }).closed).toBe(false)
  })
})
