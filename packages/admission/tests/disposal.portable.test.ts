import { DeadlineExceededError } from '@resiliencejs/cancellation'
import { ClosedError } from '@resiliencejs/sync'
import { describe, expect, it } from '@fixture/test-runner'
import { Queue, type QueueEvent } from '../src/index.js'
import { lateScope } from './late-clock.js'

describe('disposing a queue', () => {
  it.each(['open', 'closed'])('hands over each remaining value once from an %s queue', (state) => {
    const discarded: unknown[] = []
    const queue = new Queue<string | undefined>({
      onDiscard: (value, reason) => discarded.push([value, reason]),
    })
    for (const value of ['taken', 'a', undefined, 'b']) queue.tryEnqueue(value)
    expect(queue.tryDequeue()).toEqual({ kind: 'item', value: 'taken' })
    if (state === 'closed') queue.close()
    queue.dispose()
    queue.dispose()
    queue.close()
    expect(discarded).toEqual([
      ['a', 'disposed'],
      [undefined, 'disposed'],
      ['b', 'disposed'],
    ])
    expect(queue.tryDequeue()).toEqual({ kind: 'closed' })
    expect(() => queue.tryEnqueue('late')).toThrow(ClosedError)
  })

  it('ends waits at once', async () => {
    const queue = new Queue<string>()
    const { scope, expire } = lateScope()
    const overdue = queue.dequeue({ scope })
    const waiting = queue.dequeue()
    expire()
    queue.dispose()
    await expect(overdue).rejects.toBeInstanceOf(DeadlineExceededError)
    await expect(waiting).rejects.toBeInstanceOf(ClosedError)
    await expect(queue.dequeue()).rejects.toBeInstanceOf(ClosedError)
  })

  it('happens at the end of a using block', () => {
    const discarded: string[] = []
    {
      using queue = new Queue<string>({ onDiscard: (value) => discarded.push(value) })
      queue.tryEnqueue('a')
    }
    expect(discarded).toEqual(['a'])
  })

  it('gives a value that a handoff was about to transfer to discard handling only', async () => {
    const discarded: string[] = []
    const queue = new Queue<string>({ onDiscard: (value) => discarded.push(value) })
    const { scope, expire } = lateScope()
    const overdue = queue.dequeue({ scope })
    const next = queue.dequeue()
    scope.signal.addEventListener('abort', () => queue.dispose())
    expire()
    queue.tryEnqueue('a')
    expect(discarded).toEqual(['a'])
    await expect(overdue).rejects.toBeInstanceOf(DeadlineExceededError)
    await expect(next).rejects.toBeInstanceOf(ClosedError)
  })
})

describe('discard handling', () => {
  it('runs after the queue was disposed and its waits ended, and can use the queue', async () => {
    const seen: unknown[] = []
    const controller = new AbortController()
    const queue: Queue<string> = new Queue<string>({
      onDiscard: (value) => {
        controller.abort('too late')
        queue.dispose()
        seen.push([value, queue.snapshot(), queue.tryDequeue()])
      },
    })
    const { scope, expire } = lateScope()
    const overdue = queue.dequeue({ scope }).catch(() => {})
    const waiting = queue.dequeue({ signal: controller.signal })
    // The values arrive while a consumer waits, so disposal finds both.
    scope.signal.addEventListener('abort', () => {
      queue.tryEnqueue('b')
      queue.dispose()
    })
    expire()
    queue.tryEnqueue('a')
    const after = {
      buffered: 0,
      bufferedWeight: 0,
      waitingProducers: 0,
      waitingConsumers: 0,
      closed: true,
      failed: false,
      activeGroups: 0,
      waitingForReadiness: 0,
      intakePaused: false,
    }
    expect(seen).toEqual([
      ['a', after, { kind: 'closed' }],
      ['b', after, { kind: 'closed' }],
    ])
    await expect(waiting).rejects.toBeInstanceOf(ClosedError)
    await overdue
  })

  it('reports each failure without affecting the queue or other values', async () => {
    const events: QueueEvent[] = []
    const discarded: string[] = []
    const queue = new Queue<string>({
      onEvent: (event) => events.push(event),
      onDiscard: (value) => {
        discarded.push(value)
        if (value === 'throws') throw new Error('thrown')
        return value === 'rejects' ? Promise.reject(new Error('rejected')) : undefined
      },
    })
    for (const value of ['throws', 'rejects', 'fine']) queue.tryEnqueue(value)
    events.length = 0
    queue.dispose()
    expect(discarded).toEqual(['throws', 'rejects', 'fine'])
    const counts = {
      buffered: 0,
      bufferedWeight: 0,
      waitingProducers: 0,
      waitingConsumers: 0,
      closed: true,
      failed: false,
      activeGroups: 0,
      waitingForReadiness: 0,
      intakePaused: false,
    }
    const committed = [
      { type: 'queue.disposed', ...counts },
      { type: 'item.discarded', ...counts },
      { type: 'discard.failed', error: new Error('thrown'), ...counts },
      { type: 'item.discarded', ...counts },
      { type: 'item.discarded', ...counts },
    ]
    expect(events).toEqual(committed)
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 0)
    })
    expect(events).toEqual([
      ...committed,
      { type: 'discard.failed', error: new Error('rejected'), ...counts },
    ])
  })

  it.each([
    [
      'throws',
      () => {
        throw new Error('discard failed')
      },
    ],
    ['rejects', () => Promise.reject(new Error('discard failed'))],
  ])('leaves disposal unaffected when it %s and nobody observes', (_name, onDiscard) => {
    const queue = new Queue<string>({ onDiscard })
    queue.tryEnqueue('a')
    queue.dispose()
    expect(queue.tryDequeue()).toEqual({ kind: 'closed' })
  })

  it('must be a function', () => {
    expect(() => new Queue({ onDiscard: 'log' as unknown as () => void })).toThrow(TypeError)
  })
})
