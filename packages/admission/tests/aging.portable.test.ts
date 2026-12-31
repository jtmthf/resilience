import { Duration, type DurationInput } from '@resiliencejs/time'
import { createVirtualClock } from '@resiliencejs/time/testing'
import { array, assert, constantFrom, nat, property, record } from 'fast-check'
import { describe, expect, it } from '@fixture/test-runner'
import { Queue, type QueueOptions, type QueueOrder } from '../src/index.js'

const accepted = { kind: 'accepted' }

interface Job {
  readonly name: string
  readonly rank: number
}

const seconds = (count: number) => Duration.seconds(count)

/** A queue whose values gain a priority of one per interval, on a clock that the test moves. */
function agingQueue(options: QueueOptions<Job> & { readonly interval?: DurationInput } = {}) {
  const { interval = '1s', ...rest } = options
  const clock = createVirtualClock({ monotonic: Duration.hours(3) })
  const queue = new Queue<Job>({
    order: { priority: ({ rank }) => rank, ageByOneEvery: interval },
    time: clock,
    ...rest,
  })
  return {
    clock,
    queue,
    add: (name: string, rank: number) => queue.tryEnqueue({ name, rank }),
    take: () => {
      const taken = queue.tryDequeue()
      return taken.kind === 'item' ? taken.value.name : taken.kind
    },
  }
}

describe('a queue whose priorities age', () => {
  it('serves an older value first once it has waited long enough', () => {
    const { clock, add, take } = agingQueue()
    add('old', 0)
    clock.advanceBy(Duration.milliseconds(1_999))
    add('early', 2)
    clock.advanceBy(Duration.milliseconds(2))
    add('late', 2)
    expect([take(), take(), take()]).toEqual(['early', 'old', 'late'])
  })

  it('serves values of equal effective priority in arrival order', () => {
    // One priority is worth 0.7 seconds, which no binary fraction represents.
    const { clock, add, take } = agingQueue({ interval: '700ms' })
    const names: string[] = []
    for (let step = 0; step < 200; step++) {
      // Each value gained as much by waiting as the next one starts with.
      names.push(`${step}`)
      add(`${step}`, step / 10)
      clock.advanceBy(Duration.milliseconds(70))
    }
    expect(names.map(take)).toEqual(names)
  })

  it('serves simultaneous values by priority, whatever the time is', () => {
    const { clock, add, take } = agingQueue()
    for (const [name, rank] of [
      ['a', -1.5],
      ['b', 0],
      ['c', 2.25],
      ['d', 0],
    ] as const) {
      add(name, rank)
    }
    clock.advanceBy(Duration.weeks(1_000))
    expect([take(), take(), take(), take()]).toEqual(['c', 'b', 'd', 'a'])
  })

  it('promotes a value under sustained arrivals that would otherwise overtake it forever', () => {
    const served = (order: QueueOrder<Job>) => {
      const { clock, add, take } = agingQueue({ order })
      add('background', 0)
      const names: string[] = []
      // Two urgent values arrive for every one that is served.
      for (let round = 0; round < 50; round++) {
        add('urgent', 10)
        add('urgent', 10)
        names.push(take())
        clock.advanceBy(seconds(1))
      }
      return names.indexOf('background')
    }
    const priority = ({ rank }: Job) => rank
    expect(served({ priority })).toBe(-1)
    // The 20 values of the first ten seconds precede it. Those that arrive later do not.
    expect(served({ priority, ageByOneEvery: '1s' })).toBe(20)
  })

  it('agrees with a sort by effective priority at the instant of each selection', async () => {
    const step = record({
      elapsed: nat(4),
      rank: constantFrom(-2, -0.1, 0, 0.1, 0.5, 1, 3),
      take: nat(2),
    })
    await assert(
      property(array(step, { maxLength: 60 }), (steps) => {
        const { clock, queue } = agingQueue({ interval: '300ms' })
        // Counted in whole tenths of a priority and steps of 30 ms, so the expected order is exact.
        let now = 0
        let waiting: { readonly job: Job; readonly since: number }[] = []
        for (const [index, { elapsed, rank, take }] of steps.entries()) {
          clock.advanceBy(Duration.milliseconds(30 * elapsed))
          now += elapsed
          const job = { name: `${index}`, rank }
          queue.tryEnqueue(job)
          waiting.push({ job, since: now })
          for (let count = 0; count < take; count++) {
            const effective = ({ job: { rank: initial }, since }: (typeof waiting)[number]) =>
              Math.round(initial * 10) + (now - since)
            const [best] = waiting.toSorted((left, right) => effective(right) - effective(left))
            waiting = waiting.filter((each) => each !== best)
            expect(queue.tryDequeue()).toEqual(
              best === undefined ? { kind: 'empty' } : { kind: 'item', value: best.job },
            )
          }
        }
      }),
    )
  })

  it('ages a value from when the queue accepts it, not while its producer waits', async () => {
    const { clock, queue, add, take } = agingQueue({ capacity: { count: 2 } })
    add('first', 9)
    add('second', 8)
    const waiting = queue.enqueue({ name: 'waited', rank: 0 })
    clock.advanceBy(seconds(10))
    expect([take(), take()]).toEqual(['first', 'second'])
    expect(await waiting).toEqual(accepted)
    // Had the value aged since its producer called, it would come first.
    add('next', 1)
    expect([take(), take()]).toEqual(['next', 'waited'])
  })

  it('reads the clock once to accept a value and never to deliver or discard one', () => {
    let readings = 0
    const clock = createVirtualClock()
    const queue = new Queue<number>({
      order: { priority: (value) => value, ageByOneEvery: seconds(1) },
      time: {
        monotonicNow: () => {
          readings++
          return clock.monotonicNow()
        },
      },
    })
    const initially = readings
    for (let value = 0; value < 10; value++) queue.tryEnqueue(value)
    expect(readings - initially).toBe(10)
    queue.tryDequeue()
    queue.dispose()
    expect(readings - initially).toBe(10)
  })

  it('leaves the value with its producer if the clock fails', async () => {
    const failure = new Error('stopped')
    const clock = createVirtualClock({ monotonic: seconds(5) })
    let read = () => clock.monotonicNow()
    const queue = new Queue<number>({
      order: { priority: (value) => value, ageByOneEvery: '1s' },
      time: { monotonicNow: () => read() },
    })
    queue.tryEnqueue(1)
    read = () => {
      throw failure
    }
    expect(() => queue.tryEnqueue(2)).toThrow(failure)
    await expect(queue.enqueue(2)).rejects.toBe(failure)
    // Nor can it measure from before the queue existed, or on another timeline.
    read = () => clock.monotonicNow().subtract(seconds(1))
    expect(() => queue.tryEnqueue(2)).toThrow(RangeError)
    read = () => createVirtualClock({ monotonic: seconds(9) }).monotonicNow()
    expect(() => queue.tryEnqueue(2)).toThrow(RangeError)
    expect(queue.snapshot().buffered).toBe(1)
  })

  it('cannot be used by its clock while it accepts a value', () => {
    const clock = createVirtualClock()
    let onRead = () => {}
    const queue: Queue<number> = new Queue<number>({
      order: { priority: (value) => value, ageByOneEvery: '1s' },
      time: {
        monotonicNow: () => {
          onRead()
          return clock.monotonicNow()
        },
      },
    })
    onRead = () => void queue.tryDequeue()
    expect(() => queue.tryEnqueue(1)).toThrow('while its order decides')
    expect(queue.snapshot().buffered).toBe(0)
  })

  it('refuses a priority too large to age, and keeps the order of the largest others', () => {
    const { add, take } = agingQueue()
    const { MAX_VALUE } = Number
    expect(() => add('lost', MAX_VALUE)).toThrow(RangeError)
    expect(() => add('lost', -MAX_VALUE)).toThrow(RangeError)
    add('low', -1e200)
    add('usual', 0)
    add('high', 1e200)
    expect([take(), take(), take(), take()]).toEqual(['high', 'usual', 'low', 'empty'])
  })

  it('uses the clock of the host by default', () => {
    const queue = new Queue<number>({ order: { priority: (value) => value, ageByOneEvery: '1h' } })
    for (const value of [1, 3, 2]) queue.tryEnqueue(value)
    expect(queue.tryDequeue()).toEqual({ kind: 'item', value: 3 })
  })
})

describe('the ageByOneEvery option', () => {
  const priority = (value: number) => value

  it('refuses a comparator, which decides alone', () => {
    const compare = (left: number, right: number) => left - right
    for (const order of [
      { compare, ageByOneEvery: '1s' },
      { compare, priority, ageByOneEvery: '1s' },
    ]) {
      expect(() => new Queue<number>({ order: order as unknown as QueueOrder<number> })).toThrow(
        TypeError,
      )
    }
  })

  it('needs a priority', () => {
    const order = { ageByOneEvery: '1s' } as unknown as QueueOrder<number>
    expect(() => new Queue<number>({ order })).toThrow(TypeError)
  })

  it.each<[string, unknown, new () => Error]>([
    ['zero', Duration.zero, RangeError],
    ['a number', 1_000, TypeError],
    ['an instant', createVirtualClock().monotonicNow(), TypeError],
    ['null', null, TypeError],
  ])('refuses %s', (...[, ageByOneEvery, error]) => {
    const order = { priority, ageByOneEvery: ageByOneEvery as Duration }
    expect(() => new Queue<number>({ order })).toThrow(error)
  })

  it('refuses text that is no duration', () => {
    expect(() => new Queue<number>({ order: { priority, ageByOneEvery: 'soon' } })).toThrow()
  })
})
