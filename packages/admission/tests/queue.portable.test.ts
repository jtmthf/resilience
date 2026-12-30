import { createCancellationScope, DeadlineExceededError } from '@resiliencejs/cancellation'
import { Deadline, Duration } from '@resiliencejs/time'
import { createVirtualClock } from '@resiliencejs/time/testing'
import { describe, expect, it } from '@fixture/test-runner'
import { Queue, type DequeuedItem } from '../src/index.js'
import { lateScope } from './late-clock.js'

/** The value received, or the rejection reason. */
function received(delivery: Promise<DequeuedItem<unknown>>): Promise<unknown> {
  return delivery.then(
    ({ value }) => value,
    (reason: unknown) => ({ rejected: reason }),
  )
}

describe('Queue', () => {
  it('returns values in the order they were enqueued and then reports that it is empty', () => {
    const queue = new Queue<number>()
    for (const value of [1, 2, 3]) expect(queue.tryEnqueue(value)).toEqual({ kind: 'accepted' })
    expect([1, 2, 3].map(() => queue.tryDequeue())).toEqual([
      { kind: 'item', value: 1 },
      { kind: 'item', value: 2 },
      { kind: 'item', value: 3 },
    ])
    expect(queue.tryDequeue()).toEqual({ kind: 'empty' })
  })

  it.each(['producer', 'consumer'])(
    'passes any value on unchanged when the %s comes first',
    async (first) => {
      const failure = Promise.reject(new Error('payload'))
      failure.catch(() => {})
      for (const value of [undefined, null, 0, '', Symbol('item'), failure, () => {}]) {
        const queue = new Queue<unknown>()
        const early = first === 'consumer' ? queue.dequeue() : undefined
        expect(await queue.enqueue(value)).toEqual({ kind: 'accepted' })
        const item = await (early ?? queue.dequeue())
        expect(item.kind).toBe('item')
        expect(item.value).toBe(value)
        expect(queue.tryDequeue()).toEqual({ kind: 'empty' })
      }
    },
  )

  it('tells a queued undefined or null from an empty queue', () => {
    const queue = new Queue<undefined | null>()
    queue.tryEnqueue(undefined)
    queue.tryEnqueue(null)
    expect(queue.tryDequeue()).toEqual({ kind: 'item', value: undefined })
    expect(queue.tryDequeue()).toEqual({ kind: 'item', value: null })
    expect(queue.tryDequeue()).toEqual({ kind: 'empty' })
  })

  it('serves waiting consumers in arrival order', async () => {
    const queue = new Queue<string>()
    const order: string[] = []
    const consumers = ['first', 'second', 'third'].map(async (name) => {
      const { value } = await queue.dequeue()
      order.push(`${name} ${value}`)
    })
    for (const value of ['a', 'b', 'c']) queue.tryEnqueue(value)
    await Promise.all(consumers)
    expect(order).toEqual(['first a', 'second b', 'third c'])
  })

  it('gives a value to a waiting consumer before a later immediate dequeue can take it', async () => {
    const queue = new Queue<string>()
    const waiting = queue.dequeue()
    queue.tryEnqueue('a')
    expect(queue.tryDequeue()).toEqual({ kind: 'empty' })
    expect(await received(waiting)).toBe('a')
  })
})

describe('an interrupted caller', () => {
  it('changes nothing if it was interrupted before it started', async () => {
    const queue = new Queue<string>()
    queue.tryEnqueue('a')
    const scope = createCancellationScope()
    scope.cancel('scope')
    const signal = AbortSignal.abort('signal')
    for (const [options, reason] of [
      [{ signal }, 'signal'],
      [{ scope }, 'scope'],
      [{ signal, scope }, 'scope'],
    ] as const) {
      await expect(queue.enqueue('refused', options)).rejects.toBe(reason)
      await expect(queue.dequeue(options)).rejects.toBe(reason)
    }
    expect(queue.tryDequeue()).toEqual({ kind: 'item', value: 'a' })
    expect(queue.tryDequeue()).toEqual({ kind: 'empty' })
  })

  it.each([false, null, 0, 'stopped'])(
    'leaves the queue with the original reason %j and passes its turn on',
    async (reason) => {
      const queue = new Queue<string>()
      const scope = createCancellationScope()
      const interrupted = queue.dequeue({ scope })
      const next = queue.dequeue()
      scope.cancel(reason)
      queue.tryEnqueue('a')
      expect(await received(interrupted)).toEqual({ rejected: reason })
      expect(await received(next)).toBe('a')
    },
  )

  it('leaves a value that nobody else waits for in the queue', async () => {
    const queue = new Queue<string>()
    const controller = new AbortController()
    const interrupted = queue.dequeue({ signal: controller.signal })
    controller.abort('stopped')
    queue.tryEnqueue('a')
    expect(await received(interrupted)).toEqual({ rejected: 'stopped' })
    expect(queue.tryDequeue()).toEqual({ kind: 'item', value: 'a' })
  })

  it.each(['producer', 'consumer'])(
    'keeps a value it was given before the interruption when the %s came first',
    async (first) => {
      const queue = new Queue<string>()
      const controller = new AbortController()
      const { signal } = controller
      const scope = createCancellationScope()
      if (first === 'producer') queue.tryEnqueue('a')
      const delivery = queue.dequeue({ signal, scope })
      if (first === 'consumer') queue.tryEnqueue('a')
      controller.abort('late')
      scope.cancel('late')
      queue.tryEnqueue('b')
      expect(await received(delivery)).toBe('a')
      expect(queue.tryDequeue()).toEqual({ kind: 'item', value: 'b' })
    },
  )

  it('leaves the queue when the deadline of its scope expires', async () => {
    const time = createVirtualClock()
    const deadline = Deadline.after(Duration.seconds(1), time)
    const scope = createCancellationScope({ deadline, time })
    const queue = new Queue<string>()
    const expired = queue.dequeue({ scope })
    time.advanceBy(Duration.seconds(1))
    await expect(expired).rejects.toBeInstanceOf(DeadlineExceededError)
    expect(time.pendingTimerCount).toBe(0)
    await expect(queue.enqueue('refused', { scope })).rejects.toBeInstanceOf(DeadlineExceededError)
    expect(queue.tryDequeue()).toEqual({ kind: 'empty' })
  })

  it('never receives a value after its deadline, even if its timer is late', async () => {
    const queue = new Queue<string>()
    const { scope, expire } = lateScope()
    const overdue = queue.dequeue({ scope })
    const next = queue.dequeue()
    expire()
    queue.tryEnqueue('a')
    await expect(overdue).rejects.toBeInstanceOf(DeadlineExceededError)
    expect(await received(next)).toBe('a')

    const alone = lateScope()
    const last = queue.dequeue({ scope: alone.scope })
    alone.expire()
    queue.tryEnqueue('b')
    await expect(last).rejects.toBeInstanceOf(DeadlineExceededError)
    expect(queue.tryDequeue()).toEqual({ kind: 'item', value: 'b' })
  })

  it('rejects with the error of a clock that fails and keeps the value', async () => {
    const queue = new Queue<string>()
    let failing = false
    const { scope } = lateScope(() => {
      if (failing) throw new Error('clock failed')
    })
    const broken = queue.dequeue({ scope })
    failing = true
    queue.tryEnqueue('a')
    await expect(broken).rejects.toThrow('clock failed')
    await expect(queue.dequeue({ scope })).rejects.toThrow('clock failed')
    await expect(queue.enqueue('refused', { scope })).rejects.toThrow('clock failed')
    expect(queue.tryDequeue()).toEqual({ kind: 'item', value: 'a' })
    expect(queue.tryDequeue()).toEqual({ kind: 'empty' })
  })

  it('rejects invalid sources without changing the queue', async () => {
    const queue = new Queue<string>()
    const invalid = { signal: new AbortController() } as unknown as { signal: AbortSignal }
    await expect(queue.enqueue('a', invalid)).rejects.toBeInstanceOf(TypeError)
    await expect(queue.dequeue(invalid)).rejects.toBeInstanceOf(TypeError)
    expect(queue.tryDequeue()).toEqual({ kind: 'empty' })
  })
})

describe('an abort listener that uses the queue during a handoff', () => {
  it('cannot take a value from consumers that already wait', async () => {
    const queue = new Queue<string>()
    const { scope, expire } = lateScope()
    const overdue = received(queue.dequeue({ scope }))
    const next = queue.dequeue()
    const seen: unknown[] = []
    const late: Promise<unknown>[] = []
    scope.signal.addEventListener('abort', () => {
      seen.push(queue.tryEnqueue('b'), queue.tryDequeue())
      late.push(received(queue.dequeue()))
    })
    expire()
    queue.tryEnqueue('a')
    expect(seen).toEqual([{ kind: 'accepted' }, { kind: 'empty' }])
    expect(await received(next)).toBe('a')
    expect(await Promise.all(late)).toEqual(['b'])
    expect(await overdue).toEqual({ rejected: scope.cancellation?.reason })
  })

  it('can take the value if nobody else waits', async () => {
    const queue = new Queue<string>()
    const { scope, expire } = lateScope()
    const overdue = received(queue.dequeue({ scope }))
    const seen: unknown[] = []
    scope.signal.addEventListener('abort', () => seen.push(queue.tryDequeue()))
    expire()
    queue.tryEnqueue('a')
    expect(seen).toEqual([{ kind: 'item', value: 'a' }])
    expect(queue.tryDequeue()).toEqual({ kind: 'empty' })
    expect(await overdue).toEqual({ rejected: scope.cancellation?.reason })
  })

  it('never nests deliveries, however many consumers are overdue', async () => {
    const queue = new Queue<number>()
    const count = 300
    let depth = 0
    let deepest = 0
    const scopes = Array.from({ length: count }, () => lateScope())
    const outcomes = scopes.map(({ scope }, index) => {
      scope.signal.addEventListener('abort', () => {
        deepest = Math.max(deepest, ++depth)
        queue.tryEnqueue(index)
        depth--
      })
      return received(queue.dequeue({ scope }))
    })
    for (const { expire } of scopes) expire()
    queue.tryEnqueue(-1)
    expect(deepest).toBe(1)
    expect(await Promise.all(outcomes)).toEqual(
      scopes.map(({ scope }) => ({ rejected: scope.cancellation?.reason })),
    )
    const values = Array.from({ length: count + 1 }, () => queue.tryDequeue())
    expect(values).toEqual(values.map((_, index) => ({ kind: 'item', value: index - 1 })))
    expect(queue.tryDequeue()).toEqual({ kind: 'empty' })
  })

  it('does not strand a consumer whose clock enqueues a value as it starts waiting', async () => {
    const queue = new Queue<string>()
    let reads = 0
    let enqueueAt = Infinity
    const { scope } = lateScope(() => {
      if (++reads === enqueueAt) queue.tryEnqueue('a')
    })
    // Try every read of the clock that a dequeue makes.
    for (let read = 1; ; read++) {
      reads = 0
      enqueueAt = read
      const controller = new AbortController()
      const delivery = received(queue.dequeue({ scope, signal: controller.signal }))
      if (reads < read) {
        controller.abort('stopped')
        expect(await delivery).toEqual({ rejected: 'stopped' })
        expect(read).toBeGreaterThan(1)
        return
      }
      controller.abort('stopped')
      expect(await delivery).toBe('a')
    }
  })
})
