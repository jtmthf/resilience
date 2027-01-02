import { createCancellationScope, DeadlineExceededError } from '@resiliencejs/cancellation'
import { ClosedError } from '@resiliencejs/sync'
import { describe, expect, it } from '@fixture/test-runner'
import { Queue } from '../src/index.js'
import { lateScope } from './late-clock.js'

const done = { done: true, value: undefined }

async function collect<T>(values: AsyncIterable<T>): Promise<T[]> {
  const collected: T[] = []
  for await (const value of values) collected.push(value)
  return collected
}

describe('iterating a queue', () => {
  it('ends once the queue is closed and its values were delivered', async () => {
    const queue = new Queue<string | undefined>()
    queue.tryEnqueue('a')
    const values = collect(queue)
    queue.tryEnqueue(undefined)
    queue.tryEnqueue('b')
    queue.close()
    expect(await values).toEqual(['a', undefined, 'b'])
    expect(await collect(queue)).toEqual([])
    queue.dispose()
    expect(await collect(queue)).toEqual([])
  })

  it('ends a loop that waits when the queue closes', async () => {
    const queue = new Queue<string>()
    const loops = [collect(queue), collect(queue.items())]
    await Promise.resolve()
    expect(queue.snapshot().waitingConsumers).toBe(2)
    queue.close()
    expect(await Promise.all(loops)).toEqual([[], []])
  })

  it('shares values between loops and other consumers in arrival order', async () => {
    const queue = new Queue<number>()
    const first = queue.items()
    const second = queue.items()
    const received = [first.next(), queue.dequeue(), second.next(), first.next()]
    for (const value of [1, 2, 3, 4]) queue.tryEnqueue(value)
    expect(await Promise.all(received)).toEqual([
      { done: false, value: 1 },
      { kind: 'item', value: 2 },
      { done: false, value: 3 },
      { done: false, value: 4 },
    ])
  })

  it('passes queued promises on without waiting for them', async () => {
    const queue = new Queue<Promise<string>>()
    const never = new Promise<string>(() => {})
    queue.tryEnqueue(never)
    queue.close()
    for await (const value of queue) expect(value === never).toBe(true)
    expect(queue.snapshot().buffered).toBe(0)
  })

  it('rejects when the queue is disposed, so that a loop cannot mistake it for completion', async () => {
    const queue = new Queue<string>()
    const waiting = collect(queue)
    queue.dispose()
    await expect(waiting).rejects.toBeInstanceOf(ClosedError)
    await expect(collect(queue)).rejects.toBeInstanceOf(ClosedError)
  })
})

describe('leaving an iterator', () => {
  it('leaves the other values and consumers alone after a break', async () => {
    const queue = new Queue<string>()
    for (const value of ['a', 'b', 'c']) queue.tryEnqueue(value)
    for await (const value of queue) {
      expect(value).toBe('a')
      break
    }
    queue.close()
    expect(await collect(queue)).toEqual(['b', 'c'])
  })

  it('ends only the waits of an iterator that is cancelled', async () => {
    const queue = new Queue<string>()
    const controller = new AbortController()
    const cancelled = collect(queue.items({ signal: controller.signal }))
    const other = collect(queue)
    controller.abort('stopped')
    queue.tryEnqueue('a')
    queue.close()
    await expect(cancelled).rejects.toBe('stopped')
    expect(await other).toEqual(['a'])
  })

  it('rejects with the original reason even if that is the closed error of the queue', async () => {
    const queue = new Queue<string>()
    const scope = createCancellationScope()
    const loop = collect(queue.items({ scope }))
    const reason = new ClosedError()
    scope.cancel(reason)
    queue.close()
    await expect(loop).rejects.toBe(reason)
  })

  it('rejects after its deadline, even if its timer is late', async () => {
    const queue = new Queue<string>()
    const { scope, expire } = lateScope()
    const loop = collect(queue.items({ scope }))
    expire()
    queue.close()
    await expect(loop).rejects.toBeInstanceOf(DeadlineExceededError)
  })

  it('withdraws pending requests, so that they take no value from other consumers', async () => {
    const queue = new Queue<string>()
    const iterator = queue.items()
    const pending = [iterator.next(), iterator.next()]
    const other = queue.dequeue()
    expect(await iterator.return()).toEqual(done)
    expect(queue.snapshot().waitingConsumers).toBe(1)
    queue.tryEnqueue('a')
    queue.tryEnqueue('b')
    expect(await Promise.all(pending)).toEqual([done, done])
    expect(await other).toEqual({ kind: 'item', value: 'a' })
    expect(await iterator.next()).toEqual(done)
    expect(await iterator.return()).toEqual(done)
    expect(queue.tryDequeue()).toEqual({ kind: 'item', value: 'b' })
  })

  it('lets an observer of the withdrawal enqueue a value for another consumer', async () => {
    const queue: Queue<string> = new Queue<string>({
      onEvent: ({ type }) => {
        if (type === 'consumer.interrupted') queue.tryEnqueue('a')
      },
    })
    const iterator = queue.items()
    const pending = [iterator.next(), iterator.next()]
    const other = queue.dequeue()
    void iterator.return()
    expect(await Promise.all(pending)).toEqual([done, done])
    expect(await other).toEqual({ kind: 'item', value: 'a' })
    expect(queue.snapshot().buffered).toBe(1)
  })

  it('leaves the queue once its earlier requests were served', async () => {
    const queue = new Queue<string>()
    const iterator = queue.items()
    const served = iterator.next()
    queue.tryEnqueue('a')
    const other = queue.dequeue()
    await iterator.return()
    expect(await served).toEqual({ done: false, value: 'a' })
    expect(queue.snapshot().waitingConsumers).toBe(1)
    queue.tryEnqueue('b')
    expect(await other).toEqual({ kind: 'item', value: 'b' })
  })

  it('takes no buffered value if a clock leaves the iterator first', async () => {
    const queue = new Queue<string>()
    queue.tryEnqueue('a')
    let leaving = false
    const { scope } = lateScope(() => {
      if (leaving) void iterator.return()
    })
    const iterator = queue.items({ scope })
    leaving = true
    expect(await iterator.next()).toEqual(done)
    expect(queue.snapshot().buffered).toBe(1)
  })

  it('takes no value if a clock leaves the iterator as it starts waiting', async () => {
    let reads = 0
    let leaveAt = Infinity
    // Try every read of the clock that a request makes.
    for (let read = 1; ; read++) {
      const queue = new Queue<string>()
      const { scope } = lateScope(() => {
        if (++reads === leaveAt) void iterator.return()
      })
      const iterator = queue.items({ scope })
      reads = 0
      leaveAt = read
      const next = iterator.next()
      const reached = reads >= read
      leaveAt = Infinity
      queue.tryEnqueue('a')
      if (!reached) {
        expect(await next).toEqual({ done: false, value: 'a' })
        expect(read).toBeGreaterThan(1)
        return
      }
      expect(await next).toEqual(done)
      expect(queue.snapshot()).toEqual({
        buffered: 1,
        bufferedWeight: 1,
        waitingProducers: 0,
        waitingConsumers: 0,
        closed: false,
        failed: false,
        activeGroups: 0,
        waitingForReadiness: 0,
        intakePaused: false,
      })
    }
  })
})
