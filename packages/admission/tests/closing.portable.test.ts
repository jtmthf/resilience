import { createCancellationScope, DeadlineExceededError } from '@resiliencejs/cancellation'
import { ClosedError, type WaitOptions } from '@resiliencejs/sync'
import { describe, expect, it } from '@fixture/test-runner'
import { Queue, type QueueEvent } from '../src/index.js'
import { lateScope } from './late-clock.js'

describe('closing a queue', () => {
  it.each(['close', 'dispose'] as const)(
    'by %s() comes before an interruption by its observer',
    async (method) => {
      const controller = new AbortController()
      const { signal } = controller
      const onEvent = ({ type }: QueueEvent) => {
        if (type === 'queue.closed' || type === 'queue.disposed') controller.abort('stopped')
      }
      const queue = new Queue<string>({
        capacity: { count: 1 },
        waiters: { producers: 1 },
        onEvent,
      })
      const consumer = queue.dequeue({ signal })
      queue[method]()
      expect(signal.aborted).toBe(true)
      await expect(consumer).rejects.toBeInstanceOf(ClosedError)
    },
  )

  describe('while a deadline that had passed has yet to be noticed', () => {
    const ends = ['close', 'dispose'] as const

    /** A queue where producers wait, because it is full or holds nothing. */
    function crowded(count: 0 | 1, onEvent?: (event: QueueEvent) => void) {
      const queue = new Queue<string>({
        capacity: { count },
        waiters: { producers: 3 },
        onEvent,
      })
      if (count === 1) queue.tryEnqueue('buffered')
      return queue
    }

    it.each(ends)('%s() lets its listeners interrupt others first', async (end) => {
      for (const count of [0, 1] as const) {
        const events: string[] = []
        const queue = crowded(count, ({ type }) => events.push(type))
        const { scope, expire } = lateScope()
        const controller = new AbortController()
        const overdue = queue.enqueue('a', { scope })
        const interrupted = queue.enqueue('b', { signal: controller.signal })
        const last = queue.enqueue('c')
        scope.signal.addEventListener('abort', () => controller.abort('stopped'))
        expire()
        events.length = 0
        queue[end]()
        await expect(overdue).rejects.toBeInstanceOf(DeadlineExceededError)
        await expect(interrupted).rejects.toBe('stopped')
        await expect(last).rejects.toBeInstanceOf(ClosedError)
        expect(events.slice(0, 4)).toEqual([
          'producer.interrupted',
          'producer.interrupted',
          end === 'close' ? 'queue.closed' : 'queue.disposed',
          'producer.closed',
        ])
      }
    })

    it.each(ends)('%s() hands nothing over', async (end) => {
      const results: unknown[] = []
      const queue: Queue<string> = crowded(0, ({ type }) => {
        if (type === 'producer.interrupted') results.push(queue.tryDequeue())
      })
      const { scope, expire } = lateScope()
      const overdue = queue.enqueue('a', { scope })
      const waiting = queue.enqueue('b')
      expire()
      queue[end]()
      expect(results).toEqual([{ kind: 'closed' }])
      await expect(overdue).rejects.toBeInstanceOf(DeadlineExceededError)
      await expect(waiting).rejects.toBeInstanceOf(ClosedError)
    })

    it('reports only disposal if a listener disposes the queue as it closes', async () => {
      const events: string[] = []
      const queue = crowded(1, ({ type }) => events.push(type))
      const { scope, expire } = lateScope()
      scope.signal.addEventListener('abort', () => queue.dispose())
      const overdue = queue.enqueue('a', { scope })
      expire()
      events.length = 0
      queue.close()
      await expect(overdue).rejects.toBeInstanceOf(DeadlineExceededError)
      expect(events).toEqual(['producer.interrupted', 'queue.disposed', 'item.discarded'])
    })

    it('interrupts a call that looks for a peer', async () => {
      const queue = crowded(0)
      const closing = lateScope()
      const interrupting = lateScope()
      const controller = new AbortController()
      closing.scope.signal.addEventListener('abort', () => queue.close())
      interrupting.scope.signal.addEventListener('abort', () => controller.abort('stopped'))
      const producers = [closing, interrupting].map(({ scope }) => queue.enqueue('a', { scope }))
      closing.expire()
      interrupting.expire()
      await expect(queue.dequeue({ signal: controller.signal })).rejects.toBe('stopped')
      for (const producer of producers) {
        await expect(producer).rejects.toBeInstanceOf(DeadlineExceededError)
      }
    })

    it('interrupts a producer while consumers can still be served', async () => {
      const queue = new Queue<string>({ capacity: { count: 1 }, waiters: { producers: 1 } })
      const closing = lateScope()
      const interrupting = lateScope()
      const controller = new AbortController()
      let producer: Promise<unknown> = Promise.resolve()
      closing.scope.signal.addEventListener('abort', () => {
        producer = queue.enqueue('b', { signal: controller.signal })
        queue.close()
      })
      interrupting.scope.signal.addEventListener('abort', () => controller.abort('stopped'))
      const consumers = [closing, interrupting].map(({ scope }) => queue.dequeue({ scope }))
      closing.expire()
      interrupting.expire()
      queue.tryEnqueue('a')
      await expect(producer).rejects.toBe('stopped')
      for (const consumer of consumers) {
        await expect(consumer).rejects.toBeInstanceOf(DeadlineExceededError)
      }
      expect(queue.tryDequeue()).toEqual({ kind: 'item', value: 'a' })
    })
  })

  it('ends waits as its last value leaves, before an observer can interrupt them', async () => {
    const controller = new AbortController()
    const queue = new Queue<string>({
      onEvent: ({ type }) => {
        if (type === 'item.dequeued') controller.abort('stopped')
      },
    })
    const { scope, expire } = lateScope()
    scope.signal.addEventListener('abort', () => queue.close())
    const overdue = queue.dequeue({ scope })
    const served = queue.dequeue()
    const left = queue.dequeue({ signal: controller.signal })
    expire()
    queue.tryEnqueue('a')
    expect(controller.signal.aborted).toBe(true)
    await expect(overdue).rejects.toBeInstanceOf(DeadlineExceededError)
    expect(await served).toEqual({ kind: 'item', value: 'a' })
    await expect(left).rejects.toBeInstanceOf(ClosedError)
  })

  it('refuses new values and lets consumers finish the buffered ones', async () => {
    const queue = new Queue<string>()
    for (const value of ['a', 'b', 'c']) queue.tryEnqueue(value)
    queue.close()
    expect(() => queue.tryEnqueue('late')).toThrow(ClosedError)
    await expect(queue.enqueue('late')).rejects.toBeInstanceOf(ClosedError)
    expect(await queue.dequeue()).toEqual({ kind: 'item', value: 'a' })
    expect(queue.tryDequeue()).toEqual({ kind: 'item', value: 'b' })
    queue.close()
    expect(queue.tryDequeue()).toEqual({ kind: 'item', value: 'c' })
    expect(queue.tryDequeue()).toEqual({ kind: 'closed' })
    await expect(queue.dequeue()).rejects.toBeInstanceOf(ClosedError)
  })

  it('ends every wait on an empty queue', async () => {
    const queue = new Queue<string>()
    const waits = [queue.dequeue(), queue.dequeue({ scope: createCancellationScope() })]
    queue.close()
    for (const wait of waits) await expect(wait).rejects.toBeInstanceOf(ClosedError)
    expect(queue.snapshot().waitingConsumers).toBe(0)
  })

  it('reports an interruption that came before closure, even if its timer is late', async () => {
    const queue = new Queue<string>()
    const { scope, expire } = lateScope()
    const first = queue.dequeue()
    const overdue = queue.dequeue({ scope })
    expire()
    queue.close()
    await expect(first).rejects.toBeInstanceOf(ClosedError)
    await expect(overdue).rejects.toBeInstanceOf(DeadlineExceededError)
    await expect(queue.dequeue({ scope })).rejects.toBeInstanceOf(DeadlineExceededError)
    await expect(queue.enqueue('a', { scope })).rejects.toBeInstanceOf(DeadlineExceededError)
  })

  it('serves a buffered value before it ends the other waits when closed during a handoff', async () => {
    const queue = new Queue<string>()
    const { scope, expire } = lateScope()
    const overdue = queue.dequeue({ scope })
    const next = queue.dequeue()
    const last = queue.dequeue()
    scope.signal.addEventListener('abort', () => {
      queue.close()
      expect(queue.tryDequeue()).toEqual({ kind: 'empty' })
    })
    expire()
    queue.tryEnqueue('a')
    await expect(overdue).rejects.toBeInstanceOf(DeadlineExceededError)
    expect(await next).toEqual({ kind: 'item', value: 'a' })
    await expect(last).rejects.toBeInstanceOf(ClosedError)
  })

  it.each(['close', 'dispose'] as const)(
    'admits no consumer whose clock calls %s() as it starts waiting',
    async (end) => {
      let reads = 0
      let endAt = Infinity
      // Try every read of the clock that a dequeue makes.
      for (let read = 1; ; read++) {
        const events: string[] = []
        const controller = new AbortController()
        const queue = new Queue<string>({
          onEvent({ type }) {
            events.push(type)
            if (type === 'consumer.waiting' && queue.closed) controller.abort('too late')
          },
        })
        const { scope } = lateScope(() => {
          if (++reads === endAt) queue[end]()
        })
        reads = 0
        endAt = read
        const delivery = queue.dequeue({ scope, signal: controller.signal })
        if (reads < read) {
          queue.close()
          await expect(delivery).rejects.toBeInstanceOf(ClosedError)
          expect(read).toBeGreaterThan(1)
          return
        }
        await expect(delivery).rejects.toBeInstanceOf(ClosedError)
        expect(events).toEqual([end === 'close' ? 'queue.closed' : 'queue.disposed'])
        expect(queue.snapshot()).toEqual({
          buffered: 0,
          bufferedWeight: 0,
          waitingProducers: 0,
          waitingConsumers: 0,
          closed: true,
          failed: false,
          activeGroups: 0,
          waitingForReadiness: 0,
          intakePaused: false,
        })
      }
    },
  )

  it.each(['producer', 'consumer'] as const)(
    'ends everyone behind a %s whose clock interrupts it in several ways',
    async (side) => {
      const queue = new Queue<string>({ capacity: { count: 0 }, waiters: { producers: 2 } })
      const controller = new AbortController()
      const { signal } = controller
      const reads: (() => unknown)[] = []
      const { scope } = lateScope(() => reads.shift()?.())
      signal.addEventListener('abort', () => scope.cancel('cancelled'))
      const wait = (options?: WaitOptions): Promise<unknown> =>
        side === 'producer' ? queue.enqueue('a', options) : queue.dequeue(options)
      const interrupted = wait({ scope, signal })
      const behind = wait()
      // Closing reads the clock for the overdue check, then twice more as the scope is cancelled.
      reads.push(
        () => controller.abort('stopped'),
        () => {},
        () => scope.cancellation,
      )
      queue.close()
      expect(reads).toEqual([])
      await expect(interrupted).rejects.toBe('stopped')
      expect(queue.snapshot()).toMatchObject({ waitingProducers: 0, waitingConsumers: 0 })
      const pending = Promise.resolve('pending')
      await expect(Promise.race([behind, pending])).rejects.toBeInstanceOf(ClosedError)
    },
  )

  it('ends each wait once when an abort listener closes or disposes the queue again', async () => {
    const queue = new Queue<string>()
    const { scope, expire } = lateScope()
    const outcomes: string[] = []
    const track = (name: string, wait: Promise<unknown>) =>
      wait.catch((error: unknown) => outcomes.push(`${name} ${String(ClosedError.is(error))}`))
    const waits = [
      track('first', queue.dequeue()),
      track('overdue', queue.dequeue({ scope })),
      track('last', queue.dequeue()),
    ]
    scope.signal.addEventListener('abort', () => {
      queue.close()
      queue.dispose()
      waits.push(track('late', queue.dequeue()))
    })
    expire()
    queue.close()
    expect(queue.snapshot()).toEqual({
      buffered: 0,
      bufferedWeight: 0,
      waitingProducers: 0,
      waitingConsumers: 0,
      closed: true,
      failed: false,
      activeGroups: 0,
      waitingForReadiness: 0,
      intakePaused: false,
    })
    await Promise.all(waits)
    expect(outcomes.toSorted()).toEqual(['first true', 'last true', 'late true', 'overdue false'])
  })
})
