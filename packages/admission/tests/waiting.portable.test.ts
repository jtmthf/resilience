import { createCancellationScope, DeadlineExceededError } from '@resiliencejs/cancellation'
import { ClosedError } from '@resiliencejs/sync'
import { describe, expect, it } from '@fixture/test-runner'
import { Queue, WaiterLimitError, type DequeueResult } from '../src/index.js'
import { lateScope } from './late-clock.js'

const accepted = { kind: 'accepted' }
const full = { kind: 'full' }

function drain<T>(queue: Queue<T>): T[] {
  const values: T[] = []
  for (let result: DequeueResult<T> = queue.tryDequeue(); result.kind === 'item';) {
    values.push(result.value)
    result = queue.tryDequeue()
  }
  return values
}

/** A queue whose values are their own weight. It holds up to five units. */
const weighted = (producers = 5) =>
  new Queue<number>({ capacity: { weight: 5 }, weight: (value) => value, waiters: { producers } })

describe('a producer that finds the queue full', () => {
  it('waits until its value fits', async () => {
    const queue = new Queue<string>({ capacity: { count: 1 } })
    await queue.enqueue('a')
    let settled = false
    const waiting = queue.enqueue('b').finally(() => (settled = true))
    await Promise.resolve()
    expect(settled).toBe(false)
    expect(queue.snapshot()).toMatchObject({ buffered: 1, waitingProducers: 1 })
    expect(queue.tryDequeue()).toEqual({ kind: 'item', value: 'a' })
    expect(queue.snapshot()).toMatchObject({ buffered: 1, waitingProducers: 0 })
    expect(await waiting).toEqual(accepted)
    expect(await queue.dequeue()).toEqual({ kind: 'item', value: 'b' })
  })

  it('is served in arrival order, and no immediate call overtakes it', async () => {
    const queue = new Queue<string>({ capacity: { count: 3 } })
    for (const value of ['a', 'b', 'c']) queue.tryEnqueue(value)
    const order: string[] = []
    const producers = ['d', 'e', 'f'].map(async (value) => {
      await queue.enqueue(value)
      order.push(value)
    })
    queue.tryDequeue()
    expect(queue.tryEnqueue('barging')).toEqual(full)
    expect(drain(queue)).toEqual(['b', 'c', 'd', 'e', 'f'])
    await Promise.all(producers)
    expect(order).toEqual(['d', 'e', 'f'])
  })

  it('waits behind a heavier value even if its own would fit', async () => {
    const queue = weighted()
    queue.tryEnqueue(2)
    queue.tryEnqueue(2)
    const heavy = queue.enqueue(4)
    const light = queue.enqueue(1)
    expect(queue.tryEnqueue(1)).toEqual(full)
    queue.tryDequeue()
    expect(queue.snapshot()).toMatchObject({ bufferedWeight: 2, waitingProducers: 2 })
    queue.tryDequeue()
    expect(queue.snapshot()).toMatchObject({ bufferedWeight: 5, waitingProducers: 0 })
    await Promise.all([heavy, light])
    expect(drain(queue)).toEqual([4, 1])
  })

  it('lets several values in when one heavy value leaves', async () => {
    const queue = weighted()
    queue.tryEnqueue(5)
    const producers = [2, 2, 1, 1].map((value) => queue.enqueue(value))
    await queue.dequeue()
    expect(queue.snapshot()).toMatchObject({
      buffered: 3,
      bufferedWeight: 5,
      waitingProducers: 1,
    })
    expect(drain(queue)).toEqual([2, 2, 1, 1])
    await Promise.all(producers)
  })

  it('hands its value to a loop that iterates the queue', async () => {
    const queue = new Queue<number>({ capacity: { count: 1 }, waiters: { producers: 4 } })
    const producers = [1, 2, 3, 4].map((value) => queue.enqueue(value))
    const received: number[] = []
    for await (const value of queue) {
      received.push(value)
      if (value === 4) break
    }
    await Promise.all(producers)
    expect(received).toEqual([1, 2, 3, 4])
  })
})

describe('an interrupted producer', () => {
  it('keeps its value and gives its place to another without anything being consumed', async () => {
    const queue = new Queue<string>({ capacity: { count: 1 } })
    queue.tryEnqueue('a')
    const controller = new AbortController()
    const interrupted = queue.enqueue('b', { signal: controller.signal })
    await expect(queue.enqueue('c')).rejects.toBeInstanceOf(WaiterLimitError)
    controller.abort('stopped')
    expect(queue.snapshot()).toMatchObject({ buffered: 1, waitingProducers: 0 })
    const next = queue.enqueue('d')
    await expect(interrupted).rejects.toBe('stopped')
    expect(drain(queue)).toEqual(['a', 'd'])
    expect(await next).toEqual(accepted)
  })

  it('lets a lighter value behind it in', async () => {
    const queue = weighted()
    queue.tryEnqueue(3)
    const scope = createCancellationScope()
    const heavy = queue.enqueue(5, { scope })
    const light = queue.enqueue(2)
    scope.cancel('stopped')
    expect(await light).toEqual(accepted)
    await expect(heavy).rejects.toBe('stopped')
    expect(drain(queue)).toEqual([3, 2])
  })

  it('never has its value accepted after its deadline, even if its timer is late', async () => {
    const queue = new Queue<string>({ capacity: { count: 1 }, waiters: { producers: 2 } })
    queue.tryEnqueue('a')
    const { scope, expire } = lateScope()
    const overdue = queue.enqueue('b', { scope })
    const next = queue.enqueue('c')
    expire()
    expect(drain(queue)).toEqual(['a', 'c'])
    await expect(overdue).rejects.toBeInstanceOf(DeadlineExceededError)
    expect(await next).toEqual(accepted)
  })

  it('cannot take back a value that was accepted first', async () => {
    const queue = new Queue<string>({ capacity: { count: 1 } })
    queue.tryEnqueue('a')
    const controller = new AbortController()
    const waiting = queue.enqueue('b', { signal: controller.signal })
    queue.tryDequeue()
    controller.abort('late')
    expect(await waiting).toEqual(accepted)
    expect(drain(queue)).toEqual(['b'])
  })

  it('rejects with the error of a clock that fails and keeps its value', async () => {
    const queue = new Queue<string>({ capacity: { count: 1 } })
    queue.tryEnqueue('a')
    let failing = false
    const { scope } = lateScope(() => {
      if (failing) throw new Error('clock failed')
    })
    const broken = queue.enqueue('b', { scope })
    failing = true
    expect(drain(queue)).toEqual(['a'])
    await expect(broken).rejects.toThrow('clock failed')
  })
})

describe('producers that share an interruption source', () => {
  it.each(['signal', 'scope'] as const)(
    'all keep their values when the %s ends their waits, even if one makes room for the next',
    async (source) => {
      const queue = new Queue<number>({
        capacity: { weight: 5 },
        weight: (value) => value,
        waiters: { producers: 3 },
      })
      queue.tryEnqueue(3)
      const controller = new AbortController()
      const scope = createCancellationScope()
      const options = source === 'signal' ? { signal: controller.signal } : { scope }
      const producers = [5, 1].map((value) => queue.enqueue(value, options))
      const other = queue.enqueue(2)
      controller.abort('stopped')
      scope.cancel('stopped')
      for (const producer of producers) await expect(producer).rejects.toBe('stopped')
      expect(await other).toEqual(accepted)
      expect(drain(queue)).toEqual([3, 2])
    },
  )
})

describe('ending a queue with waiting producers', () => {
  it('leaves their values with them when it closes and still delivers the buffered ones', async () => {
    const queue = new Queue<string>({ capacity: { count: 1 }, waiters: { producers: 2 } })
    queue.tryEnqueue('a')
    const { scope, expire } = lateScope()
    const overdue = queue.enqueue('b', { scope })
    const waiting = queue.enqueue('c')
    expire()
    queue.close()
    expect(queue.snapshot()).toMatchObject({ buffered: 1, waitingProducers: 0, closed: true })
    await expect(overdue).rejects.toBeInstanceOf(DeadlineExceededError)
    await expect(waiting).rejects.toBeInstanceOf(ClosedError)
    expect(drain(queue)).toEqual(['a'])
  })

  it('discards only the values it had accepted when it is disposed', async () => {
    const seen: unknown[] = []
    const queue: Queue<string> = new Queue<string>({
      capacity: { count: 1 },
      onDiscard: (value) => seen.push([value, queue.snapshot().waitingProducers]),
    })
    queue.tryEnqueue('a')
    const waiting = queue.enqueue('b')
    queue.dispose()
    expect(seen).toEqual([['a', 0]])
    expect(queue.snapshot()).toMatchObject({ buffered: 0, bufferedWeight: 0 })
    await expect(waiting).rejects.toBeInstanceOf(ClosedError)
  })

  it.each(['close', 'dispose'] as const)(
    'accepts nothing after an abort listener calls %s() as space returns',
    async (end) => {
      const discarded: string[] = []
      const queue = new Queue<string>({
        capacity: { count: 1 },
        waiters: { producers: 2 },
        onDiscard: (value) => discarded.push(value),
      })
      queue.tryEnqueue('a')
      const { scope, expire } = lateScope()
      const overdue = queue.enqueue('b', { scope })
      const next = queue.enqueue('c')
      scope.signal.addEventListener('abort', () => queue[end]())
      expire()
      expect(queue.tryDequeue()).toEqual({ kind: 'item', value: 'a' })
      await expect(overdue).rejects.toBeInstanceOf(DeadlineExceededError)
      await expect(next).rejects.toBeInstanceOf(ClosedError)
      expect(discarded).toEqual([])
      expect(queue.tryDequeue()).toEqual({ kind: 'closed' })
    },
  )

  it.each(['close', 'dispose'] as const)(
    'accepts nothing after the clock of a producer calls %s() as its turn comes',
    async (end) => {
      const queue = new Queue<string>({ capacity: { count: 1 } })
      queue.tryEnqueue('a')
      let ending = false
      const { scope } = lateScope(() => {
        if (ending) queue[end]()
      })
      const waiting = queue.enqueue('b', { scope })
      ending = true
      expect(queue.tryDequeue()).toEqual({ kind: 'item', value: 'a' })
      await expect(waiting).rejects.toBeInstanceOf(ClosedError)
      expect(queue.snapshot()).toMatchObject({ buffered: 0, waitingProducers: 0, closed: true })
    },
  )
})

describe('a producer whose clock uses the queue as it starts waiting', () => {
  /** Runs `use` at each read of the clock that an enqueue on a full queue makes, one at a time. */
  async function atEachRead(
    use: (queue: Queue<string>) => void,
    check: (queue: Queue<string>, waiting: Promise<unknown>) => Promise<void>,
  ): Promise<void> {
    for (let read = 1; ; read++) {
      const queue = new Queue<string>({ capacity: { count: 1 } })
      queue.tryEnqueue('a')
      // Creating the scope reads the clock too, which does not count.
      let reads = -Infinity
      const { scope } = lateScope(() => {
        if (++reads === read) use(queue)
      })
      reads = 0
      const waiting = queue.enqueue('b', { scope })
      if (reads < read) {
        queue.close()
        await expect(waiting).rejects.toBeInstanceOf(ClosedError)
        expect(read).toBeGreaterThan(1)
        return
      }
      await check(queue, waiting)
    }
  }

  it('is not stranded when space returns meanwhile', () =>
    atEachRead(
      (queue) => queue.tryDequeue(),
      async (queue, waiting) => {
        expect(await waiting).toEqual(accepted)
        expect(drain(queue)).toEqual(['b'])
      },
    ))

  it('is refused when the queue closes meanwhile', () =>
    atEachRead(
      (queue) => queue.close(),
      async (queue, waiting) => {
        await expect(waiting).rejects.toBeInstanceOf(ClosedError)
        expect(queue.snapshot().waitingProducers).toBe(0)
        expect(drain(queue)).toEqual(['a'])
      },
    ))

  it('is refused when another producer takes the last place meanwhile', async () => {
    let refused = 0
    await atEachRead(
      (queue) => void queue.enqueue('other').catch(() => {}),
      async (queue, waiting) => {
        expect(queue.snapshot().waitingProducers).toBe(1)
        await expect(waiting).rejects.toBeInstanceOf(WaiterLimitError)
        refused++
        expect(drain(queue)).toEqual(['a', 'other'])
      },
    )
    expect(refused).toBeGreaterThan(1)
  })
})

describe('the limits on waiting callers', () => {
  it('let as many producers wait as the queue holds values by default', async () => {
    const queue = new Queue<number>({ capacity: { count: 2 } })
    const producers = [1, 2, 3, 4].map((value) => queue.enqueue(value))
    const error: unknown = await queue.enqueue(5).catch((reason: unknown) => reason)
    expect(WaiterLimitError.is(error)).toBe(true)
    expect(error).toMatchObject({ name: 'WaiterLimitError', code: 'ERR_WAITER_LIMIT' })
    expect(drain(queue)).toEqual([1, 2, 3, 4])
    await Promise.all(producers)
  })

  it('can keep producers from waiting at all', async () => {
    const queue = weighted(0)
    expect(await queue.enqueue(5)).toEqual(accepted)
    await expect(queue.enqueue(1)).rejects.toBeInstanceOf(WaiterLimitError)
    expect(drain(queue)).toEqual([5])
    expect(await queue.enqueue(1)).toEqual(accepted)
  })

  it('reject excess consumers, including iterators, without affecting the others', async () => {
    const queue = new Queue<string>({ waiters: { consumers: 2 } })
    const controller = new AbortController()
    const interrupted = queue.dequeue({ signal: controller.signal })
    const waiting = queue.items().next()
    await expect(queue.dequeue()).rejects.toBeInstanceOf(WaiterLimitError)
    await expect(queue.items().next()).rejects.toBeInstanceOf(WaiterLimitError)
    controller.abort('stopped')
    const next = queue.dequeue()
    await expect(interrupted).rejects.toBe('stopped')
    queue.tryEnqueue('a')
    queue.tryEnqueue('b')
    expect(await waiting).toEqual({ done: false, value: 'a' })
    expect(await next).toEqual({ kind: 'item', value: 'b' })
  })

  it('hold for a consumer whose clock lets another take the last place', async () => {
    // Try every read of the clock that a dequeue makes.
    for (let read = 1; ; read++) {
      const queue = new Queue<string>({ waiters: { consumers: 1 } })
      let other: Promise<unknown> | undefined
      let reads = -Infinity
      const { scope } = lateScope(() => {
        if (++reads === read) other = queue.dequeue()
      })
      reads = 0
      const waiting = queue.dequeue({ scope })
      if (other === undefined) {
        // Serving the consumer reads the clock again.
        reads = Infinity
        queue.tryEnqueue('a')
        expect(await waiting).toEqual({ kind: 'item', value: 'a' })
        expect(read).toBeGreaterThan(2)
        return
      }
      await expect(waiting).rejects.toBeInstanceOf(WaiterLimitError)
      expect(queue.snapshot().waitingConsumers).toBe(1)
      queue.tryEnqueue('a')
      expect(await other).toEqual({ kind: 'item', value: 'a' })
    }
  })

  it('are separate, and do not apply to values that need no wait', async () => {
    const queue = new Queue<string>({
      capacity: { count: 1 },
      waiters: { producers: 1, consumers: 0 },
    })
    await expect(queue.dequeue()).rejects.toBeInstanceOf(WaiterLimitError)
    await queue.enqueue('a')
    const waiting = queue.enqueue('b')
    expect(await queue.dequeue()).toEqual({ kind: 'item', value: 'a' })
    expect(await queue.dequeue()).toEqual({ kind: 'item', value: 'b' })
    expect(await waiting).toEqual(accepted)
  })

  it('come after an interruption and closure', async () => {
    const queue = new Queue<string>({ capacity: { count: 1 }, waiters: { producers: 0 } })
    queue.tryEnqueue('a')
    const signal = AbortSignal.abort('stopped')
    await expect(queue.enqueue('b', { signal })).rejects.toBe('stopped')
    queue.close()
    await expect(queue.enqueue('b')).rejects.toBeInstanceOf(ClosedError)
  })
})
