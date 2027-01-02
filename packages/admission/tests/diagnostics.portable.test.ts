import { describe, expect, it } from '@fixture/test-runner'
import { Queue, type QueueEvent } from '../src/index.js'
import { lateScope } from './late-clock.js'

describe('a snapshot of a queue', () => {
  it('counts buffered values and waiting consumers without following later changes', async () => {
    const queue = new Queue<string>()
    const empty = queue.snapshot()
    queue.tryEnqueue('a')
    queue.tryEnqueue('b')
    expect(queue.snapshot()).toEqual({
      buffered: 2,
      bufferedWeight: 2,
      waitingProducers: 0,
      waitingConsumers: 0,
      closed: false,
      failed: false,
      activeGroups: 0,
      waitingForReadiness: 0,
      intakePaused: false,
    })
    queue.tryDequeue()
    await queue.dequeue()

    const controller = new AbortController()
    const interrupted = queue.dequeue({ signal: controller.signal })
    const served = queue.dequeue()
    expect(queue.snapshot()).toEqual({
      buffered: 0,
      bufferedWeight: 0,
      waitingProducers: 0,
      waitingConsumers: 2,
      closed: false,
      failed: false,
      activeGroups: 0,
      waitingForReadiness: 0,
      intakePaused: false,
    })
    controller.abort('stopped')
    expect(queue.snapshot()).toEqual({
      buffered: 0,
      bufferedWeight: 0,
      waitingProducers: 0,
      waitingConsumers: 1,
      closed: false,
      failed: false,
      activeGroups: 0,
      waitingForReadiness: 0,
      intakePaused: false,
    })
    queue.tryEnqueue('c')
    expect(queue.snapshot()).toEqual({
      buffered: 0,
      bufferedWeight: 0,
      waitingProducers: 0,
      waitingConsumers: 0,
      closed: false,
      failed: false,
      activeGroups: 0,
      waitingForReadiness: 0,
      intakePaused: false,
    })
    expect(empty).toEqual({
      buffered: 0,
      bufferedWeight: 0,
      waitingProducers: 0,
      waitingConsumers: 0,
      closed: false,
      failed: false,
      activeGroups: 0,
      waitingForReadiness: 0,
      intakePaused: false,
    })
    await expect(interrupted).rejects.toBe('stopped')
    expect(await served).toEqual({ kind: 'item', value: 'c' })
  })
})

describe('queue events', () => {
  it('report each transition with the counts it left', async () => {
    const events: QueueEvent[] = []
    const queue = new Queue<string>({ onEvent: (event) => events.push(event) })
    queue.tryEnqueue('a')
    queue.tryDequeue()
    queue.tryDequeue()
    const controller = new AbortController()
    const interrupted = queue.dequeue({ signal: controller.signal })
    const served = queue.dequeue()
    controller.abort('stopped')
    queue.tryEnqueue('b')
    await expect(interrupted).rejects.toBe('stopped')
    await served
    // A caller interrupted before it starts never waits.
    await expect(queue.dequeue({ signal: controller.signal })).rejects.toBe('stopped')
    expect(events).toEqual([
      {
        type: 'item.enqueued',
        buffered: 1,
        bufferedWeight: 1,
        waitingProducers: 0,
        waitingConsumers: 0,
        closed: false,
        failed: false,
        activeGroups: 0,
        waitingForReadiness: 0,
        intakePaused: false,
      },
      {
        type: 'item.dequeued',
        buffered: 0,
        bufferedWeight: 0,
        waitingProducers: 0,
        waitingConsumers: 0,
        closed: false,
        failed: false,
        activeGroups: 0,
        waitingForReadiness: 0,
        intakePaused: false,
      },
      {
        type: 'consumer.waiting',
        buffered: 0,
        bufferedWeight: 0,
        waitingProducers: 0,
        waitingConsumers: 1,
        closed: false,
        failed: false,
        activeGroups: 0,
        waitingForReadiness: 0,
        intakePaused: false,
      },
      {
        type: 'consumer.waiting',
        buffered: 0,
        bufferedWeight: 0,
        waitingProducers: 0,
        waitingConsumers: 2,
        closed: false,
        failed: false,
        activeGroups: 0,
        waitingForReadiness: 0,
        intakePaused: false,
      },
      {
        type: 'consumer.interrupted',
        buffered: 0,
        bufferedWeight: 0,
        waitingProducers: 0,
        waitingConsumers: 1,
        closed: false,
        failed: false,
        activeGroups: 0,
        waitingForReadiness: 0,
        intakePaused: false,
      },
      {
        type: 'item.enqueued',
        buffered: 1,
        bufferedWeight: 1,
        waitingProducers: 0,
        waitingConsumers: 1,
        closed: false,
        failed: false,
        activeGroups: 0,
        waitingForReadiness: 0,
        intakePaused: false,
      },
      {
        type: 'item.dequeued',
        buffered: 0,
        bufferedWeight: 0,
        waitingProducers: 0,
        waitingConsumers: 0,
        closed: false,
        failed: false,
        activeGroups: 0,
        waitingForReadiness: 0,
        intakePaused: false,
      },
    ])
    expect(events.every((event) => Object.isFrozen(event))).toBe(true)
  })

  it('report closure and then the values and waits that follow it', async () => {
    const events: QueueEvent[] = []
    const queue = new Queue<string>({ onEvent: (event) => events.push(event) })
    queue.tryEnqueue('a')
    queue.close()
    queue.close()
    queue.tryDequeue()
    queue.dispose()
    expect(events.slice(1)).toEqual([
      {
        type: 'queue.closed',
        buffered: 1,
        bufferedWeight: 1,
        waitingProducers: 0,
        waitingConsumers: 0,
        closed: true,
        failed: false,
        activeGroups: 0,
        waitingForReadiness: 0,
        intakePaused: false,
      },
      {
        type: 'item.dequeued',
        buffered: 0,
        bufferedWeight: 0,
        waitingProducers: 0,
        waitingConsumers: 0,
        closed: true,
        failed: false,
        activeGroups: 0,
        waitingForReadiness: 0,
        intakePaused: false,
      },
    ])

    events.length = 0
    const waited = new Queue<string>({ onEvent: (event) => events.push(event) })
    const waits = [waited.dequeue().catch(() => {}), waited.items().next()]
    const left = waited.items()
    void left.next()
    void left.return()
    waited.close()
    await Promise.all(waits)
    expect(events.slice(3)).toEqual([
      {
        type: 'consumer.interrupted',
        buffered: 0,
        bufferedWeight: 0,
        waitingProducers: 0,
        waitingConsumers: 2,
        closed: false,
        failed: false,
        activeGroups: 0,
        waitingForReadiness: 0,
        intakePaused: false,
      },
      {
        type: 'queue.closed',
        buffered: 0,
        bufferedWeight: 0,
        waitingProducers: 0,
        waitingConsumers: 0,
        closed: true,
        failed: false,
        activeGroups: 0,
        waitingForReadiness: 0,
        intakePaused: false,
      },
      {
        type: 'consumer.closed',
        buffered: 0,
        bufferedWeight: 0,
        waitingProducers: 0,
        waitingConsumers: 0,
        closed: true,
        failed: false,
        activeGroups: 0,
        waitingForReadiness: 0,
        intakePaused: false,
      },
      {
        type: 'consumer.closed',
        buffered: 0,
        bufferedWeight: 0,
        waitingProducers: 0,
        waitingConsumers: 0,
        closed: true,
        failed: false,
        activeGroups: 0,
        waitingForReadiness: 0,
        intakePaused: false,
      },
    ])
  })

  it('report how a producer waited and how its wait ended', async () => {
    const events: string[] = []
    const queue = new Queue<number>({
      capacity: { count: 2, weight: 5 },
      weight: (value) => value,
      waiters: { consumers: 1 },
      onEvent: ({ type, buffered, bufferedWeight, waitingProducers }) =>
        events.push(`${type} ${buffered}/${bufferedWeight} ${waitingProducers}`),
    })
    queue.tryEnqueue(4)
    expect(queue.tryEnqueue(3)).toEqual({ kind: 'full' })
    const controller = new AbortController()
    const waits = [
      queue.enqueue(3),
      queue.enqueue(2, { signal: controller.signal }),
      queue.enqueue(1),
    ].map((wait) => wait.catch(() => {}))
    controller.abort()
    queue.tryDequeue()
    waits.push(queue.enqueue(5).catch(() => {}))
    queue.close()
    await Promise.all(waits)
    expect(events).toEqual([
      'item.enqueued 1/4 0',
      'producer.waiting 1/4 1',
      'producer.waiting 1/4 2',
      'producer.refused 1/4 2',
      'producer.interrupted 1/4 1',
      'item.dequeued 0/0 1',
      'item.enqueued 1/3 0',
      'producer.waiting 1/3 1',
      'queue.closed 1/3 0',
      'producer.closed 1/3 0',
    ])
  })

  it('report a consumer that was refused because too many wait', async () => {
    const types: string[] = []
    const queue = new Queue<string>({
      waiters: { consumers: 1 },
      onEvent: ({ type }) => types.push(type),
    })
    const waiting = queue.dequeue()
    await expect(queue.dequeue()).rejects.toThrow('limit: 1')
    queue.tryEnqueue('a')
    await waiting
    expect(types).toEqual([
      'consumer.waiting',
      'consumer.refused',
      'item.enqueued',
      'item.dequeued',
    ])
  })

  it('leave waiting producers unaffected by an observer that throws or uses the queue', async () => {
    const taken: unknown[] = []
    const queue: Queue<string> = new Queue<string>({
      capacity: { count: 1 },
      onEvent({ type }) {
        // Space returns while the producer is still being told to wait.
        if (type === 'producer.waiting') taken.push(queue.tryDequeue())
        throw new Error('observer failed')
      },
    })
    queue.tryEnqueue('a')
    expect(await queue.enqueue('b')).toEqual({ kind: 'accepted' })
    expect(taken).toEqual([{ kind: 'item', value: 'a' }])
    expect(queue.tryDequeue()).toEqual({ kind: 'item', value: 'b' })
  })

  it('report a late deadline between the enqueue that found it and the delivery', async () => {
    const types: string[] = []
    const queue = new Queue<string>({ onEvent: ({ type }) => types.push(type) })
    const { scope, expire } = lateScope()
    const overdue = queue.dequeue({ scope }).catch(() => {})
    const next = queue.dequeue()
    expire()
    types.length = 0
    queue.tryEnqueue('a')
    expect(types).toEqual(['item.enqueued', 'consumer.interrupted', 'item.dequeued'])
    await Promise.all([overdue, next])
  })

  it.each([
    [
      'throws',
      (): void => {
        throw new Error('observer failed')
      },
    ],
    ['rejects', () => Promise.reject(new Error('observer failed'))],
  ])('leave the queue unaffected when the observer %s', async (_name, fail) => {
    let calls = 0
    const queue = new Queue<string>({
      onEvent() {
        calls++
        return fail()
      },
    })
    const controller = new AbortController()
    const interrupted = queue.dequeue({ signal: controller.signal })
    const served = queue.dequeue()
    controller.abort('stopped')
    expect(queue.tryEnqueue('a')).toEqual({ kind: 'accepted' })
    await expect(interrupted).rejects.toBe('stopped')
    expect(await served).toEqual({ kind: 'item', value: 'a' })
    expect(await queue.enqueue('b')).toEqual({ kind: 'accepted' })
    expect(queue.tryDequeue()).toEqual({ kind: 'item', value: 'b' })
    expect(queue.snapshot()).toEqual({
      buffered: 0,
      bufferedWeight: 0,
      waitingProducers: 0,
      waitingConsumers: 0,
      closed: false,
      failed: false,
      activeGroups: 0,
      waitingForReadiness: 0,
      intakePaused: false,
    })
    expect(calls).toBe(7)
  })

  it('arrive one at a time and in order when the observer uses the queue', async () => {
    const log: string[] = []
    let depth = 0
    let replies = 0
    const queue: Queue<string> = new Queue<string>({
      onEvent({ type }) {
        expect(++depth).toBe(1)
        log.push(type)
        if (type === 'item.enqueued' && replies++ === 0) {
          // The consumer that already waits comes first.
          expect(queue.tryDequeue()).toEqual({ kind: 'empty' })
          queue.tryEnqueue('b')
        }
        depth--
      },
    })
    const served = queue.dequeue()
    queue.tryEnqueue('a')
    expect(await served).toEqual({ kind: 'item', value: 'a' })
    expect(queue.tryDequeue()).toEqual({ kind: 'item', value: 'b' })
    expect(log).toEqual([
      'consumer.waiting',
      'item.enqueued',
      'item.enqueued',
      'item.dequeued',
      'item.dequeued',
    ])
  })

  it('serve a consumer from the observer that reports its wait', async () => {
    const queue: Queue<string> = new Queue<string>({
      onEvent({ type }) {
        if (type === 'consumer.waiting') queue.tryEnqueue('a')
      },
    })
    expect(await queue.dequeue()).toEqual({ kind: 'item', value: 'a' })
    expect(queue.snapshot()).toEqual({
      buffered: 0,
      bufferedWeight: 0,
      waitingProducers: 0,
      waitingConsumers: 0,
      closed: false,
      failed: false,
      activeGroups: 0,
      waitingForReadiness: 0,
      intakePaused: false,
    })
  })

  it('keep the value for the next consumer when the observer interrupts the first', async () => {
    const controller = new AbortController()
    const queue: Queue<string> = new Queue<string>({
      onEvent({ type }) {
        if (type === 'item.enqueued') controller.abort('stopped')
        if (type === 'consumer.interrupted') queue.tryEnqueue('b')
      },
    })
    const interrupted = queue.dequeue({ signal: controller.signal })
    const next = queue.dequeue()
    queue.tryEnqueue('a')
    await expect(interrupted).rejects.toBe('stopped')
    expect(await next).toEqual({ kind: 'item', value: 'a' })
    expect(queue.tryDequeue()).toEqual({ kind: 'item', value: 'b' })
    expect(queue.tryDequeue()).toEqual({ kind: 'empty' })
  })

  it('require a function', () => {
    expect(() => new Queue({ onEvent: 'log' as unknown as () => void })).toThrow(TypeError)
    expect(new Queue({ onEvent: undefined }).snapshot()).toEqual({
      buffered: 0,
      bufferedWeight: 0,
      waitingProducers: 0,
      waitingConsumers: 0,
      closed: false,
      failed: false,
      activeGroups: 0,
      waitingForReadiness: 0,
      intakePaused: false,
    })
  })
})
