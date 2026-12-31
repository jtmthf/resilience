import { createCancellationScope, DeadlineExceededError } from '@resiliencejs/cancellation'
import { ClosedError } from '@resiliencejs/sync'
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
    'does not strand a consumer whose clock calls %s() as it starts waiting',
    async (end) => {
      let reads = 0
      let endAt = Infinity
      // Try every read of the clock that a dequeue makes.
      for (let read = 1; ; read++) {
        const queue = new Queue<string>()
        const { scope } = lateScope(() => {
          if (++reads === endAt) queue[end]()
        })
        reads = 0
        endAt = read
        const delivery = queue.dequeue({ scope })
        if (reads < read) {
          queue.close()
          await expect(delivery).rejects.toBeInstanceOf(ClosedError)
          expect(read).toBeGreaterThan(1)
          return
        }
        await expect(delivery).rejects.toBeInstanceOf(ClosedError)
        expect(queue.snapshot()).toEqual({
          buffered: 0,
          bufferedWeight: 0,
          waitingProducers: 0,
          waitingConsumers: 0,
          closed: true,
        })
      }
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
    })
    await Promise.all(waits)
    expect(outcomes.toSorted()).toEqual(['first true', 'last true', 'late true', 'overdue false'])
  })
})
