import { DeadlineExceededError } from '@resiliencejs/cancellation'
import { ClosedError, type WaitOptions } from '@resiliencejs/sync'
import { describe, expect, it } from '@fixture/test-runner'
import { Queue, WaiterLimitError } from '../src/index.js'
import { lateScope } from './late-clock.js'

const accepted = { kind: 'accepted' }
const full = { kind: 'full' }
const empty = { kind: 'empty' }
const item = (value: string) => ({ kind: 'item', value })

/** A queue that holds nothing, where two producers can wait unless told otherwise. */
const rendezvous = (producers = 2, consumers?: number) =>
  new Queue<string>({ capacity: { count: 0 }, waiters: { producers, consumers } })

describe('the options of a queue without a buffer', () => {
  it('must say how many producers may wait', () => {
    expect(() => new Queue({ capacity: { count: 0 } })).toThrow(/producers/)
    expect(() => new Queue({ capacity: { count: 0 }, waiters: { consumers: 1 } })).toThrow(
      TypeError,
    )
    expect(rendezvous(0).closed).toBe(false)
  })

  it('must not limit the weight of what it holds, which is always nothing', () => {
    const waiters = { producers: 1 }
    expect(() => new Queue({ capacity: { count: 0, weight: 5 }, waiters })).toThrow(/weight/)
  })
})

describe('a queue without a buffer', () => {
  it('hands a value to a consumer that already waits', async () => {
    const queue = rendezvous()
    const waiting = queue.dequeue()
    expect(queue.tryEnqueue('a')).toEqual(accepted)
    expect(await waiting).toEqual(item('a'))
    const next = queue.dequeue()
    expect(await queue.enqueue('b')).toEqual(accepted)
    expect(await next).toEqual(item('b'))
  })

  it('confirms a value only once a consumer takes it', async () => {
    const queue = rendezvous()
    let confirmed = false
    const waiting = queue.enqueue('a').finally(() => (confirmed = true))
    await Promise.resolve()
    expect(confirmed).toBe(false)
    expect(queue.snapshot()).toEqual({
      buffered: 0,
      bufferedWeight: 0,
      waitingProducers: 1,
      waitingConsumers: 0,
      closed: false,
      failed: false,
      activeGroups: 0,
      waitingForReadiness: 0,
      intakePaused: false,
    })
    expect(queue.tryDequeue()).toEqual(item('a'))
    expect(await waiting).toEqual(accepted)
    const second = queue.enqueue('b')
    expect(await queue.dequeue()).toEqual(item('b'))
    expect(await second).toEqual(accepted)
  })

  it('completes immediate calls only if a peer waits', () => {
    const queue = rendezvous()
    expect(queue.tryEnqueue('a')).toEqual(full)
    expect(queue.tryDequeue()).toEqual(empty)
    void queue.dequeue()
    expect(queue.tryEnqueue('b')).toEqual(accepted)
    expect(queue.tryEnqueue('c')).toEqual(full)
    void queue.enqueue('d')
    expect(queue.tryEnqueue('e')).toEqual(full)
    expect(queue.tryDequeue()).toEqual(item('d'))
    expect(queue.tryDequeue()).toEqual(empty)
  })

  it('serves both sides in arrival order', async () => {
    const queue = rendezvous(3)
    const order: string[] = []
    const track = async (name: string, call: Promise<unknown>) => {
      await call
      order.push(name)
    }
    const producers = ['a', 'b', 'c'].map((value) => track(value, queue.enqueue(value)))
    const received = [await queue.dequeue(), queue.tryDequeue(), await queue.dequeue()]
    expect(received).toEqual(['a', 'b', 'c'].map(item))
    await Promise.all(producers)
    expect(order).toEqual(['a', 'b', 'c'])
    const consumers = [queue.dequeue(), queue.dequeue(), queue.dequeue()]
    await queue.enqueue('d')
    queue.tryEnqueue('e')
    await queue.enqueue('f')
    expect(await Promise.all(consumers)).toEqual(['d', 'e', 'f'].map(item))
  })

  it('refuses callers beyond the limits on waiting, unless a peer waits', async () => {
    const queue = rendezvous(1, 1)
    const producer = queue.enqueue('a')
    await expect(queue.enqueue('b')).rejects.toBeInstanceOf(WaiterLimitError)
    queue.tryDequeue()
    await producer
    const consumer = queue.dequeue()
    await expect(queue.dequeue()).rejects.toBeInstanceOf(WaiterLimitError)
    await queue.enqueue('c')
    expect(await consumer).toEqual(item('c'))
  })

  it('serves a caller that must not wait if a peer does', async () => {
    const producing = rendezvous(0)
    await expect(producing.enqueue('a')).rejects.toBeInstanceOf(WaiterLimitError)
    void producing.dequeue()
    expect(await producing.enqueue('a')).toEqual(accepted)
    const consuming = rendezvous(1, 0)
    await expect(consuming.dequeue()).rejects.toBeInstanceOf(WaiterLimitError)
    void consuming.enqueue('b')
    expect(await consuming.dequeue()).toEqual(item('b'))
  })
})

describe('an interruption around a handoff', () => {
  it('leaves the value with its producer if it comes first, and the next one is served', async () => {
    const queue = rendezvous()
    const controller = new AbortController()
    const interrupted = queue.enqueue('a', { signal: controller.signal })
    const next = queue.enqueue('b')
    controller.abort('stopped')
    expect(queue.tryDequeue()).toEqual(item('b'))
    await expect(interrupted).rejects.toBe('stopped')
    expect(await next).toEqual(accepted)
  })

  it('takes no value for a consumer if it comes first', async () => {
    const queue = rendezvous()
    const controller = new AbortController()
    const interrupted = queue.dequeue({ signal: controller.signal })
    controller.abort('stopped')
    expect(queue.tryEnqueue('a')).toEqual(full)
    await expect(interrupted).rejects.toBe('stopped')
  })

  it.each(['producer', 'consumer'] as const)(
    'changes nothing on either side if the %s waited and it comes after',
    async (side) => {
      const queue = rendezvous()
      const controller = new AbortController()
      const options = { signal: controller.signal }
      const calls =
        side === 'producer'
          ? [queue.enqueue('a', options), queue.dequeue(options)]
          : [queue.dequeue(options), queue.enqueue('a', options)].toReversed()
      controller.abort('late')
      expect(await Promise.all(calls)).toEqual([accepted, item('a')])
      expect(queue.snapshot()).toMatchObject({ waitingProducers: 0, waitingConsumers: 0 })
    },
  )

  it('wins on either side once the deadline has passed, even if its timer is late', async () => {
    const queue = rendezvous()
    const producer = lateScope()
    const overdueProducer = queue.enqueue('a', { scope: producer.scope })
    producer.expire()
    expect(queue.tryDequeue()).toEqual(empty)
    await expect(overdueProducer).rejects.toBeInstanceOf(DeadlineExceededError)

    const consumer = lateScope()
    const overdueConsumer = queue.dequeue({ scope: consumer.scope })
    const next = queue.dequeue()
    consumer.expire()
    expect(await queue.enqueue('b')).toEqual(accepted)
    await expect(overdueConsumer).rejects.toBeInstanceOf(DeadlineExceededError)
    expect(await next).toEqual(item('b'))
  })

  it.each(['enqueue', 'dequeue'] as const)(
    'ends an %s() that a listener interrupts while it looks for a peer',
    async (method) => {
      for (const limit of [0, 1]) {
        const queue = method === 'enqueue' ? rendezvous(limit) : rendezvous(2, limit)
        const wait = (options?: WaitOptions): Promise<unknown> =>
          method === 'enqueue' ? queue.dequeue(options) : queue.enqueue('peer', options)
        const { scope, expire } = lateScope()
        const controller = new AbortController()
        scope.signal.addEventListener('abort', () => controller.abort('stopped'))
        const overdue = wait({ scope })
        const peer = wait()
        expire()
        const options = { signal: controller.signal }
        const call = method === 'enqueue' ? queue.enqueue('a', options) : queue.dequeue(options)
        await expect(call).rejects.toBe('stopped')
        await expect(overdue).rejects.toBeInstanceOf(DeadlineExceededError)
        expect(queue.snapshot()).toMatchObject(
          method === 'enqueue' ? { waitingConsumers: 1 } : { waitingProducers: 1 },
        )
        queue.close()
        await expect(peer).rejects.toBeInstanceOf(ClosedError)
      }
    },
  )

  it('is reported even if the listener that interrupts a call then closes the queue', async () => {
    for (const limit of [0, 1]) {
      for (const method of ['enqueue', 'dequeue', 'next'] as const) {
        const queue = method === 'enqueue' ? rendezvous(limit) : rendezvous(1, limit)
        const { scope, expire } = lateScope()
        const controller = new AbortController()
        scope.signal.addEventListener('abort', () => {
          controller.abort('stopped')
          queue.close()
        })
        const overdue =
          method === 'enqueue' ? queue.dequeue({ scope }) : queue.enqueue('a', { scope })
        expire()
        const options = { signal: controller.signal }
        const calls = {
          enqueue: () => queue.enqueue('b', options),
          dequeue: () => queue.dequeue(options),
          next: () => queue.items(options).next(),
        }
        await expect(calls[method]()).rejects.toBe('stopped')
        await expect(overdue).rejects.toBeInstanceOf(DeadlineExceededError)
      }
    }
  })

  it('gives way to closure if a listener closes the queue before it interrupts a call', async () => {
    for (const end of ['close', 'dispose'] as const) {
      for (const method of ['enqueue', 'dequeue', 'next'] as const) {
        const queue = rendezvous()
        const { scope, expire } = lateScope()
        const controller = new AbortController()
        scope.signal.addEventListener('abort', () => {
          queue[end]()
          controller.abort('stopped')
        })
        const overdue =
          method === 'enqueue' ? queue.dequeue({ scope }) : queue.enqueue('a', { scope })
        expire()
        const options = { signal: controller.signal }
        const calls = {
          enqueue: () => queue.enqueue('b', options),
          dequeue: () => queue.dequeue(options),
          next: () => queue.items(options).next(),
        }
        if (method === 'next' && end === 'close') {
          expect(await calls.next()).toEqual({ done: true, value: undefined })
        } else await expect(calls[method]()).rejects.toBeInstanceOf(ClosedError)
        await expect(overdue).rejects.toBeInstanceOf(DeadlineExceededError)
      }
    }
  })

  it('takes no value for an iterator that its own clock leaves', async () => {
    for (let read = 1; ; read++) {
      const queue = rendezvous()
      const waiting = queue.enqueue('a')
      let reads = -Infinity
      let left = false
      const { scope } = lateScope(() => {
        if (++reads !== read) return
        left = true
        void values.return()
      })
      const values = queue.items({ scope })
      reads = 0
      const result = await values.next()
      if (!left) {
        expect(read).toBeGreaterThan(2)
        expect(result).toEqual({ done: false, value: 'a' })
        await waiting
        return
      }
      expect(result).toEqual({ done: true, value: undefined })
      expect(queue.tryDequeue()).toEqual(item('a'))
      await waiting
    }
  })

  it('takes no value for an iterator that a listener leaves while it looks for one', async () => {
    const queue = rendezvous()
    const { scope, expire } = lateScope()
    const values = queue.items()
    scope.signal.addEventListener('abort', () => void values.return())
    const overdue = queue.enqueue('a', { scope })
    const waiting = queue.enqueue('b')
    expire()
    expect(await values.next()).toEqual({ done: true, value: undefined })
    await expect(overdue).rejects.toBeInstanceOf(DeadlineExceededError)
    expect(queue.tryDequeue()).toEqual(item('b'))
    await waiting
  })

  it('keeps the value with its producer if the clock of the consumer fails', async () => {
    const queue = rendezvous()
    let failing = false
    const { scope } = lateScope(() => {
      if (failing) throw new Error('clock failed')
    })
    const broken = queue.dequeue({ scope })
    failing = true
    expect(queue.tryEnqueue('a')).toEqual(full)
    await expect(broken).rejects.toThrow('clock failed')
  })
})

describe('an abort listener that uses a queue without a buffer during a handoff', () => {
  it('finds no peer at once, but is served after the call in progress', async () => {
    const queue = rendezvous()
    const { scope, expire } = lateScope()
    const immediate: unknown[] = []
    const nested: Promise<unknown>[] = []
    scope.signal.addEventListener('abort', () => {
      immediate.push(queue.tryEnqueue('barging'), queue.tryDequeue())
      nested.push(queue.enqueue('b'))
    })
    const overdue = queue.dequeue({ scope })
    const consumers = [queue.dequeue(), queue.dequeue()]
    expire()
    expect(queue.tryEnqueue('a')).toEqual(accepted)
    expect(immediate).toEqual([full, empty])
    await expect(overdue).rejects.toBeInstanceOf(DeadlineExceededError)
    expect(await Promise.all(consumers)).toEqual([item('a'), item('b')])
    expect(await Promise.all(nested)).toEqual([accepted])
  })

  it.each(['close', 'dispose'] as const)(
    'prevents the handoff on every path when it calls %s()',
    async (end) => {
      for (const path of ['tryEnqueue', 'enqueue', 'tryDequeue', 'dequeue'] as const) {
        const queue = rendezvous()
        const { scope, expire } = lateScope()
        scope.signal.addEventListener('abort', () => queue[end]())
        const producing = path === 'tryEnqueue' || path === 'enqueue'
        const wait = (options?: WaitOptions): Promise<unknown> =>
          producing ? queue.dequeue(options) : queue.enqueue('peer', options)
        const overdue = wait({ scope })
        const peer = wait()
        expire()
        if (path === 'tryEnqueue') expect(() => queue.tryEnqueue('a')).toThrow(ClosedError)
        else if (path === 'tryDequeue') expect(queue.tryDequeue()).toEqual({ kind: 'closed' })
        else {
          const call = path === 'enqueue' ? queue.enqueue('a') : queue.dequeue()
          await expect(call).rejects.toBeInstanceOf(ClosedError)
        }
        await expect(overdue).rejects.toBeInstanceOf(DeadlineExceededError)
        await expect(peer).rejects.toBeInstanceOf(ClosedError)
        expect(queue.snapshot()).toMatchObject({ waitingProducers: 0, waitingConsumers: 0 })
      }
    },
  )

  it('never nests handoffs, however many consumers are overdue', async () => {
    const queue = rendezvous(0)
    let depth = 0
    let deepest = 0
    const waits = Array.from({ length: 50 }, () => {
      const { scope, expire } = lateScope()
      scope.signal.addEventListener('abort', () => {
        deepest = Math.max(deepest, ++depth)
        queue.tryEnqueue('nested')
        depth--
      })
      const waiting = queue.dequeue({ scope }).catch((reason: unknown) => reason)
      expire()
      return waiting
    })
    expect(queue.tryEnqueue('a')).toEqual(full)
    for (const reason of await Promise.all(waits)) {
      expect(reason).toBeInstanceOf(DeadlineExceededError)
    }
    expect(deepest).toBe(1)
  })
})

describe('a caller whose clock uses a queue without a buffer', () => {
  /** Runs `use` at each read of the clock that the call makes until it settles, one at a time. */
  async function atEachRead({
    call,
    use,
    expected,
  }: {
    readonly call: (queue: Queue<string>, options: WaitOptions) => Promise<unknown>
    readonly use: (queue: Queue<string>) => Promise<unknown>
    readonly expected: { readonly call: unknown; readonly peer: unknown }
  }): Promise<void> {
    for (let read = 1; ; read++) {
      const queue = rendezvous()
      let peer: Promise<unknown> | undefined
      let reads = -Infinity
      const { scope } = lateScope(() => {
        if (++reads === read) peer = use(queue)
      })
      reads = 0
      const waiting = call(queue, { scope })
      if (peer === undefined) {
        expect(read).toBeGreaterThan(2)
        // Closing the queue reads the clock again.
        reads = -Infinity
        queue.close()
        await expect(waiting).rejects.toBeInstanceOf(ClosedError)
        return
      }
      expect(await waiting).toEqual(expected.call)
      expect(await peer).toEqual(expected.peer)
      expect(queue.snapshot()).toMatchObject({ waitingProducers: 0, waitingConsumers: 0 })
    }
  }

  it('is not stranded when a consumer arrives as a producer starts waiting', () =>
    atEachRead({
      call: (queue, options) => queue.enqueue('a', options),
      use: (queue) => queue.dequeue(),
      expected: { call: accepted, peer: item('a') },
    }))

  it('is not stranded when a producer arrives as a consumer starts waiting', () =>
    atEachRead({
      call: (queue, options) => queue.dequeue(options),
      use: (queue) => queue.enqueue('a'),
      expected: { call: item('a'), peer: accepted },
    }))

  it('hands nothing over if it closes the queue as its value is taken', async () => {
    const queue = rendezvous()
    let ending = false
    const { scope } = lateScope(() => {
      if (ending) queue.close()
    })
    const waiting = queue.enqueue('a', { scope })
    ending = true
    expect(queue.tryDequeue()).toEqual({ kind: 'closed' })
    await expect(waiting).rejects.toBeInstanceOf(ClosedError)
  })
})

describe('ending a queue without a buffer', () => {
  it.each(['close', 'dispose'] as const)(
    'leaves values with waiting producers after %s(), and discards nothing',
    async (end) => {
      const discarded: string[] = []
      const queue = new Queue<string>({
        capacity: { count: 0 },
        waiters: { producers: 1 },
        onDiscard: (value) => discarded.push(value),
      })
      const waiting = queue.enqueue('a')
      queue[end]()
      await expect(waiting).rejects.toBeInstanceOf(ClosedError)
      expect(() => queue.tryEnqueue('b')).toThrow(ClosedError)
      expect(queue.tryDequeue()).toEqual({ kind: 'closed' })
      expect(discarded).toEqual([])
    },
  )

  it('ends a loop when it closes and fails it when it is disposed', async () => {
    const collect = async (queue: Queue<string>) => {
      const values: string[] = []
      for await (const value of queue) values.push(value)
      return values
    }
    const closing = rendezvous()
    const collected = collect(closing)
    await closing.enqueue('a')
    await closing.enqueue('b')
    closing.close()
    expect(await collected).toEqual(['a', 'b'])
    const disposing = rendezvous()
    const failed = collect(disposing)
    disposing.dispose()
    await expect(failed).rejects.toBeInstanceOf(ClosedError)
  })
})

describe('the events of a queue without a buffer', () => {
  it('report each handoff as enqueued and dequeued, never as buffered', async () => {
    const events: string[] = []
    const queue = new Queue<string>({
      capacity: { count: 0 },
      waiters: { producers: 1 },
      onEvent: ({ type, buffered, waitingProducers, waitingConsumers }) => {
        events.push(`${type} ${buffered} ${waitingProducers} ${waitingConsumers}`)
      },
    })
    const producer = queue.enqueue('a')
    await expect(queue.enqueue('b')).rejects.toBeInstanceOf(WaiterLimitError)
    queue.tryDequeue()
    await producer
    const consumer = queue.dequeue()
    queue.tryEnqueue('c')
    await consumer
    expect(events).toEqual([
      'producer.waiting 0 1 0',
      'producer.refused 0 1 0',
      'item.enqueued 0 0 0',
      'item.dequeued 0 0 0',
      'consumer.waiting 0 0 1',
      'item.enqueued 0 0 0',
      'item.dequeued 0 0 0',
    ])
  })

  it('leave the handoff unaffected by an observer that throws or uses the queue', async () => {
    const results: unknown[] = []
    const queue: Queue<string> = new Queue<string>({
      capacity: { count: 0 },
      waiters: { producers: 2 },
      onEvent: ({ type }) => {
        if (type === 'producer.waiting') results.push(queue.tryDequeue())
        if (type === 'item.enqueued') queue.close()
        throw new Error('observer failed')
      },
    })
    expect(await queue.enqueue('a')).toEqual(accepted)
    expect(results).toEqual([item('a')])
    expect(queue.closed).toBe(true)
  })
})
