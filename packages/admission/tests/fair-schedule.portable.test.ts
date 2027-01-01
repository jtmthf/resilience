import { Duration, type MonotonicInstant } from '@resiliencejs/time'
import { createVirtualClock } from '@resiliencejs/time/testing'
import { describe, expect, it } from '@fixture/test-runner'
import type { Queue, QueueOptions, QueueScheduler } from '../src/index.js'
import { add, byGroup, fairQueue, job, jobs, take, type Job } from './fair-queue.js'
import { lateScope } from './late-clock.js'

/** Serves the highest rank, which grows by one for each second of waiting. Holds back jobs that rank below zero. */
const byAge: QueueScheduler<Job> = ({ eligible, now }) => {
  const ranked = eligible.map((entry) => {
    const waited = Number(now.since(entry.enqueuedAt).nanoseconds) / 1e9
    return { entry, rank: (entry.value.rank ?? 0) + waited }
  })
  const [best] = ranked.toSorted((left, right) => right.rank - left.rank)
  if (best === undefined) return { kind: 'wait' }
  if (best.rank >= 0) return { kind: 'select', entry: best.entry }
  return { kind: 'wake', at: now.add(Duration.milliseconds(Math.ceil(-best.rank * 1e3))) }
}

function scheduledQueue(schedule: QueueScheduler<Job> = byAge, options: QueueOptions<Job> = {}) {
  const time = createVirtualClock()
  const queue = fairQueue({ fairBy: byGroup, schedule }, { time, ...options })
  return { queue, time }
}

describe('a scheduler in a fair queue', () => {
  it('ranks the values of one group as time passes, while groups take turns', () => {
    const { queue, time } = scheduledQueue()
    add(queue, 'a1')
    time.advanceBy(Duration.seconds(5))
    add(queue, jobs('a2', { rank: 3 }))
    add(queue, jobs('a3', { rank: 7 }))
    add(queue, 'b1 b2')
    expect(take(queue)).toBe('a3 b1 a1 b2 a2')
  })

  it('sees one group at a time, at one instant', () => {
    const seen: string[] = []
    const instants: MonotonicInstant[] = []
    const { queue } = scheduledQueue(({ eligible, now }) => {
      seen.push(eligible.map(({ value }) => value.name).join(' '))
      instants.push(now)
      return { kind: 'wait' }
    })
    add(queue, 'a1 b1 a2')
    expect(take(queue)).toBe('')
    expect(seen).toEqual(['a1 a2', 'b1'])
    expect(instants[1]).toBe(instants[0])
  })

  it('passes over a group that is held back and wakes for the one that is ready first', async () => {
    const { queue, time } = scheduledQueue()
    add(queue, jobs('a1', { rank: -3 }))
    add(queue, jobs('b1', { rank: -2 }))
    add(queue, 'c1 c2')
    expect(take(queue)).toBe('c1 c2')
    const deliveries = [queue.dequeue(), queue.dequeue()]
    expect(time.pendingTimerCount).toBe(1)
    time.advanceBy(Duration.seconds(2))
    expect(queue.snapshot()).toMatchObject({ waitingConsumers: 1, activeGroups: 1 })
    time.advanceBy(Duration.seconds(1))
    const delivered = await Promise.all(deliveries)
    expect(delivered.map(({ value }) => value.name)).toEqual(['b1', 'a1'])
    expect(time.pendingTimerCount).toBe(0)
  })

  it('saves no credit for a group while it is held back', () => {
    const held = { current: true }
    const { queue } = scheduledQueue(({ eligible: [entry] }) =>
      entry === undefined || (held.current && entry.value.group === 'a')
        ? { kind: 'wait' }
        : { kind: 'select', entry },
    )
    add(queue, 'a1 a2 a3 b1 b2 b3 b4 b5 b6')
    expect(take(queue, 3)).toBe('b1 b2 b3')
    held.current = false
    expect(take(queue)).toBe('a1 b4 a2 b5 a3 b6')
  })

  it('saves nothing for a group that is held back again and again in its turn', () => {
    const time = createVirtualClock()
    const held = { current: false }
    const queue = fairQueue(
      {
        fairBy: byGroup,
        share: () => 3,
        schedule: ({ eligible: [entry] }) =>
          entry === undefined || (held.current && entry.value.group === 'a')
            ? { kind: 'wait' }
            : { kind: 'select', entry },
      },
      { time },
    )
    add(queue, 'a a a a a a a a a a a a a')
    add(queue, 'b b b b b b b b b b b b b')
    for (let round = 0; round < 3; round++) {
      held.current = false
      expect(take(queue, 1)).toBe('a')
      held.current = true
      expect(take(queue, 3)).toBe('b b b')
    }
    held.current = false
    expect(take(queue, 8)).toBe('a a a b b b a a')
  })

  it.each([1, 0])(
    'charges no turn that a nested call ended, with room for %s to wait',
    async (consumers) => {
      const preferred = { current: 'a3' }
      const queue: Queue<Job> = fairQueue(
        {
          fairBy: byGroup,
          share: () => 2,
          schedule: ({ eligible }) => {
            const entry =
              eligible.find(({ value }) => value.name === preferred.current) ?? eligible[0]
            return entry === undefined ? { kind: 'wait' } : { kind: 'select', entry }
          },
        },
        { waiters: { consumers } },
      )
      add(queue, 'a1 a2 a3 a4 b1 b2 b3')
      preferred.current = 'a1'
      expect(take(queue, 1)).toBe('a1')
      preferred.current = 'a3'
      const nested: string[] = []
      const reads = { left: 0 }
      const { scope } = lateScope(() => {
        if (--reads.left !== 0) return
        preferred.current = 'a2'
        nested.push(take(queue, 1))
      })
      // The second reading comes after the scheduler selected a value for the call.
      reads.left = 2
      const { value } = await queue.dequeue({ scope })
      // The turn of a was worth two values.
      expect(nested).toEqual(['a2'])
      expect(value.group).toBe('b')
      expect(take(queue)).toBe('b2 a3 a4 b3')
    },
  )

  it('charges no turn that an observer ended while the call was choosing', async () => {
    const controller = new AbortController()
    const nested: string[] = []
    const queue: Queue<Job> = fairQueue(
      {
        fairBy: byGroup,
        share: () => 2,
        schedule: ({ eligible: [entry] }) => {
          // The producer whose value is too heavy leaves, which lets the next one in.
          controller.abort()
          return entry === undefined ? { kind: 'wait' } : { kind: 'select', entry }
        },
      },
      {
        capacity: { weight: 9 },
        waiters: { producers: 2 },
        onEvent: ({ type, buffered }) => {
          if (type === 'item.enqueued' && buffered === 9) nested.push(take(queue, 1))
        },
      },
    )
    add(queue, 'a1 a2 a3 a4 b1 b2 b3 b4')
    const heavy = queue.enqueue(job('c1', { weight: 9 }), { signal: controller.signal })
    const light = queue.enqueue(job('b5'))
    const outer = take(queue, 1)
    await expect(heavy).rejects.toBe(controller.signal.reason)
    await light
    expect([...nested, outer]).toEqual(['a1', 'a2'])
    expect(take(queue)).toBe('b1 b2 a3 a4 b3 b4 b5')
  })

  it('saves up for a heavy value that it selected', () => {
    const { queue } = scheduledQueue()
    add(queue, jobs('a1 a2', { weight: 3 }))
    add(queue, 'b1 b2 b3 b4 b5 b6 b7')
    expect(take(queue)).toBe('b1 b2 a1 b3 b4 b5 a2 b6 b7')
  })

  it('leaves the turns as they were if it fails', () => {
    const failure = new Error('undecided')
    const failing = { current: false }
    const { queue } = scheduledQueue((view) => {
      if (failing.current && view.eligible[0]?.value.group === 'b') throw failure
      return byAge(view)
    })
    add(queue, 'a1 a2 b1 b2')
    expect(take(queue, 1)).toBe('a1')
    failing.current = true
    expect(() => queue.tryDequeue()).toThrow(failure)
    failing.current = false
    expect(take(queue)).toBe('b1 a2 b2')
  })

  it('leaves no group behind for a value that it fails to place', async () => {
    const failure = new Error('undecided')
    const { queue } = scheduledQueue(() => {
      throw failure
    })
    const delivery = queue.dequeue()
    expect(() => queue.tryEnqueue(job('a1'))).toThrow(failure)
    expect(queue.snapshot()).toMatchObject({ buffered: 0, activeGroups: 0, waitingConsumers: 1 })
    queue.close()
    await expect(delivery).rejects.toThrow('closed')
  })

  it('charges nobody for a value whose consumer turns out to be overdue', async () => {
    const { queue } = scheduledQueue()
    const late = lateScope()
    const overdue = queue.dequeue({ scope: late.scope })
    late.expire()
    // The consumer leaves only as the first value is about to be passed to it.
    add(queue, 'a1 a2 b1 b2')
    await expect(overdue).rejects.toThrow()
    expect(queue.snapshot()).toMatchObject({ buffered: 4, activeGroups: 2 })
    expect(take(queue)).toBe('a1 b1 a2 b2')
  })

  it('charges the group of a value that stays selected while others arrive', async () => {
    const { queue } = scheduledQueue()
    const arriving = { current: false }
    // The queue reads this clock once more as it is about to deliver.
    const { scope } = lateScope(() => {
      if (!arriving.current) return
      arriving.current = false
      add(queue, 'b1 a2')
    })
    const delivery = queue.dequeue({ scope })
    arriving.current = true
    add(queue, 'a1')
    expect(arriving.current).toBe(false)
    expect((await delivery).value.name).toBe('a1')
    expect(take(queue)).toBe('b1 a2')
  })

  it('never chooses from a group whose values are about to be evicted', async () => {
    const seen: string[] = []
    const ready = { current: false }
    const { queue } = scheduledQueue(
      ({ eligible: [entry] }) => {
        seen.push(entry?.value.name ?? 'none')
        return ready.current && entry !== undefined ? { kind: 'select', entry } : { kind: 'wait' }
      },
      { capacity: { count: 2 }, overflow: 'evict-oldest' },
    )
    add(queue, 'a1 b1')
    const delivery = queue.dequeue()
    seen.length = 0
    ready.current = true
    add(queue, 'c1')
    expect((await delivery).value.name).toBe('b1')
    expect(seen).toEqual(['b1'])
    expect(queue.snapshot().activeGroups).toBe(1)
    expect(take(queue)).toBe('c1')
  })
})
