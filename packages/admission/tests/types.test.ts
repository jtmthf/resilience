import { expect, expectTypeOf, it } from 'vitest'
import type { Permit, WaitOptions } from '@resiliencejs/sync'
import { Duration, type MonotonicInstant } from '@resiliencejs/time'
import { createVirtualClock } from '@resiliencejs/time/testing'
import {
  DrainController,
  Gate,
  Queue,
  Shutdown,
  WaitExpiredError,
  type AcceptedItem,
  type AdmissionResult,
  type GateEvent,
  type GateOptions,
  type GateSnapshot,
  type RejectionReason,
  type DequeuedItem,
  type DequeueResult,
  type DiscardedItem,
  type DiscardReason,
  type DrainEvent,
  type DrainResult,
  type DrainSnapshot,
  type EnqueueOptions,
  type EnqueueResult,
  type ItemLimits,
  type ItemMetadata,
  type OverflowAction,
  type QueueEntry,
  type QueueEvent,
  type QueueIterator,
  type QueueOverflow,
  type QueueScheduler,
  type QueueSnapshot,
  type ScheduledEntry,
  type ReadinessOptions,
  type Registration,
  type RegisterResult,
  type ShutdownEvent,
  type ShutdownReport,
  type Watermarks,
} from '../src/index.js'
import { budgets } from './shutdown-components.js'

export function rejectedUsage(queue: Queue<string>, controller: AbortController): void {
  // @ts-expect-error a queue of strings does not accept a number
  queue.tryEnqueue(1)
  // @ts-expect-error an enqueue needs a value
  void queue.enqueue()
  // @ts-expect-error an immediate operation cannot be interrupted
  queue.tryDequeue({ signal: controller.signal })
  // @ts-expect-error a signal belongs under a named option
  void queue.dequeue(controller.signal)
  // @ts-expect-error pass the signal, not its controller
  void queue.enqueue('a', { signal: controller })
  // @ts-expect-error check for an item before reading its value
  expectTypeOf(queue.tryDequeue().value)
  // @ts-expect-error without a type argument, nothing says what the queue holds
  expectTypeOf<DequeueResult<string>>(new Queue().tryDequeue())
  // @ts-expect-error pass a signal under a named option
  queue.items(controller.signal)
  // @ts-expect-error a capacity limits the count, the weight or both
  new Queue({ capacity: {} })
  // @ts-expect-error a weight is a number
  new Queue<string>({ weight: (value) => value })
  // @ts-expect-error limit producers and consumers separately
  new Queue({ waiters: 5 })
  // @ts-expect-error the strategy has another name
  new Queue({ capacity: { count: 1 }, overflow: 'drop' })
  // @ts-expect-error a strategy decides synchronously
  new Queue({ capacity: { count: 1 }, overflow: () => Promise.resolve({ kind: 'wait' }) })
  // @ts-expect-error an eviction names its entries
  new Queue({ capacity: { count: 1 }, overflow: () => ({ kind: 'evict' }) })
  new Queue<string>({
    capacity: { count: 1 },
    overflow: ({ buffered }) => {
      // @ts-expect-error the view is read-only
      buffered.length = 0
      return { kind: 'evict', entries: buffered }
    },
  })
  // @ts-expect-error an order needs a priority or a comparator
  new Queue({ order: {} })
  // @ts-expect-error a priority is a number
  new Queue<string>({ order: { priority: (value) => value } })
  // @ts-expect-error a comparator answers synchronously
  new Queue<number>({ order: { compare: (left, right) => Promise.resolve(left - right) } })
  new Queue<string>({
    order: {
      // oxlint-disable-next-line max-params -- matches the public signature
      compare: (_left, _right, metadata) => {
        // @ts-expect-error metadata is read-only
        metadata.arrival = 0
        return 0
      },
    },
  })
  // @ts-expect-error a scheduler decides synchronously
  new Queue<string>({ order: { schedule: () => Promise.resolve({ kind: 'wait' }) } })
  // @ts-expect-error a selection names its entry
  new Queue<string>({ order: { schedule: () => ({ kind: 'select' }) } })
  new Queue<string>({
    order: {
      schedule: ({ eligible }) => {
        // @ts-expect-error the view is read-only
        eligible.length = 0
        return { kind: 'wait' }
      },
    },
  })
  // @ts-expect-error the handler must accept every value that the queue holds
  new Queue<string | number>({ onDiscard: (value: string) => value })
}

it('carries the value type from the type argument to every result', () => {
  const queue = new Queue<string | undefined>()
  const options: WaitOptions = {}
  expectTypeOf(queue.tryEnqueue('a')).toEqualTypeOf<EnqueueResult>()
  expectTypeOf(queue.enqueue('b', options)).toEqualTypeOf<Promise<AcceptedItem | DiscardedItem>>()
  expectTypeOf(queue.dequeue(options)).toEqualTypeOf<Promise<DequeuedItem<string | undefined>>>()
  expectTypeOf(queue.snapshot()).toEqualTypeOf<QueueSnapshot>()
  const taken = queue.tryDequeue()
  expectTypeOf(taken).toEqualTypeOf<DequeueResult<string | undefined>>()
  if (taken.kind !== 'item') throw new Error('Expected an item')
  expectTypeOf(taken.value).toEqualTypeOf<string | undefined>()
  expect(taken.value).toBe('b')
})

it('keeps a queued promise distinct from the promise that delivers it', async () => {
  const queue = new Queue<Promise<number>>()
  queue.tryEnqueue(Promise.resolve(1))
  const { value } = await queue.dequeue()
  expectTypeOf(value).toEqualTypeOf<Promise<number>>()
  expect(await value).toBe(1)
})

it('infers the event passed to an inline observer', () => {
  const queue = new Queue<string>({
    onEvent: (event) => expectTypeOf(event).toEqualTypeOf<QueueEvent>(),
  })
  expect(queue.tryEnqueue('a').kind).toBe('accepted')
})

it('infers the value from an annotated discard handler', () => {
  const discarded: number[] = []
  const queue = new Queue({ onDiscard: (value: number) => discarded.push(value) })
  expectTypeOf(queue).toEqualTypeOf<Queue<number>>()
  queue.tryEnqueue(1)
  queue.dispose()
  expect(discarded).toEqual([1])
})

it('infers the value from an annotated weight function', async () => {
  const queue = new Queue({ capacity: { count: 1 }, weight: (job: { cost: number }) => job.cost })
  expectTypeOf(queue).toEqualTypeOf<Queue<{ cost: number }>>()
  expect(await queue.enqueue({ cost: 2 })).toEqual({ kind: 'accepted' })
  const refused = queue.tryEnqueue({ cost: 2 })
  expectTypeOf(refused.kind).toEqualTypeOf<'accepted' | 'discarded' | 'full'>()
  expect(refused.kind).toBe('full')
})

it('gives a queue without a buffer the same types as any other', async () => {
  const queue = new Queue<string>({ capacity: { count: 0 }, waiters: { producers: 1 } })
  expectTypeOf(queue).toEqualTypeOf<Queue<string>>()
  const confirmed = queue.enqueue('a')
  expectTypeOf(confirmed).toEqualTypeOf<Promise<AcceptedItem | DiscardedItem>>()
  expect(queue.tryDequeue()).toEqual({ kind: 'item', value: 'a' })
  expect(await confirmed).toEqual({ kind: 'accepted' })
})

it('passes the value to an inline weight function', () => {
  new Queue<string>({
    weight: (value) => {
      expectTypeOf(value).toEqualTypeOf<string>()
      return value.length
    },
  })
})

it('infers the value from an annotated priority or comparator', () => {
  const ranked = new Queue({ order: { priority: (job: { rank?: number }) => job.rank } })
  expectTypeOf(ranked).toEqualTypeOf<Queue<{ rank?: number }>>()
  const sorted = new Queue({ order: { compare: (left: number, right: number) => left - right } })
  expectTypeOf(sorted).toEqualTypeOf<Queue<number>>()
  for (const value of [2, 1]) sorted.tryEnqueue(value)
  expect(sorted.tryDequeue()).toEqual({ kind: 'item', value: 1 })
})

it('lets only priorities age, for a duration or its text', () => {
  const aging = new Queue({
    order: { priority: (job: { rank?: number }) => job.rank, ageByOneEvery: '1s' },
    time: createVirtualClock(),
  })
  expectTypeOf(aging).toEqualTypeOf<Queue<{ rank?: number }>>()
  new Queue<string>({
    order: {
      priority: (value) => {
        expectTypeOf(value).toEqualTypeOf<string>()
        return value.length
      },
      ageByOneEvery: Duration.seconds(1),
    },
  })
  const compare = (left: number, right: number) => left - right
  // @ts-expect-error a comparator decides alone
  expect(() => new Queue<number>({ order: { compare, ageByOneEvery: '1s' } })).toThrow(TypeError)
  // @ts-expect-error there is no priority to raise
  expect(() => new Queue<number>({ order: { ageByOneEvery: '1s' } })).toThrow(TypeError)
})

it('passes typed entries to an inline scheduler', () => {
  const queue = new Queue<string>({
    order: {
      schedule: ({ eligible, now, closed }) => {
        expectTypeOf(eligible).toEqualTypeOf<readonly ScheduledEntry<string>[]>()
        expectTypeOf(now).toEqualTypeOf<MonotonicInstant>()
        expectTypeOf(closed).toEqualTypeOf<boolean>()
        const entry = eligible.find(({ value }) => value !== 'optional')
        return entry === undefined ? { kind: 'wait' } : { kind: 'select', entry }
      },
    },
    time: createVirtualClock(),
  })
  for (const value of ['optional', 'a']) queue.tryEnqueue(value)
  expect(queue.tryDequeue()).toEqual({ kind: 'item', value: 'a' })
})

it('infers the value from an annotated scheduler', () => {
  const schedule: QueueScheduler<number> = ({ now }) => ({
    kind: 'wake',
    at: now.add(Duration.seconds(1)),
  })
  const queue = new Queue({ order: { schedule } })
  expectTypeOf(queue).toEqualTypeOf<Queue<number>>()
  // @ts-expect-error a scheduler decides alone
  expect(() => new Queue<number>({ order: { schedule, priority: () => 0 } })).toThrow(TypeError)
})

it('infers the value from an annotated group, and passes it to the rest of a fair order', () => {
  const annotated = new Queue({ order: { fairBy: (job: { tenant: string }) => job.tenant } })
  expectTypeOf(annotated).toEqualTypeOf<Queue<{ tenant: string }>>()
  const queue = new Queue<string>({
    order: {
      fairBy: (value) => {
        expectTypeOf(value).toEqualTypeOf<string>()
        return value.length
      },
      share: (value) => {
        expectTypeOf(value).toEqualTypeOf<string>()
        return value.length
      },
      priority: (value) => {
        expectTypeOf(value).toEqualTypeOf<string>()
        return 0
      },
      ageByOneEvery: '1s',
    },
  })
  queue.tryEnqueue('a')
  expectTypeOf(queue.snapshot().activeGroups).toEqualTypeOf<number>()
  expect(queue.snapshot().activeGroups).toBe(1)
  const share = () => 1
  // @ts-expect-error only groups have a share
  expect(() => new Queue<number>({ order: { share, priority: () => 0 } })).toThrow(TypeError)
})

it('passes the values and their metadata to an inline comparator', () => {
  const queue = new Queue<string>({
    order: {
      priority: (value) => {
        expectTypeOf(value).toEqualTypeOf<string>()
        return value.length
      },
      // oxlint-disable-next-line max-params -- matches the public signature
      compare: (left, right, leftMetadata, rightMetadata) => {
        expectTypeOf(left).toEqualTypeOf<string>()
        expectTypeOf(right).toEqualTypeOf<string>()
        expectTypeOf(leftMetadata).toEqualTypeOf<ItemMetadata>()
        return leftMetadata.priority - rightMetadata.priority
      },
    },
  })
  for (const value of ['long', 'a']) queue.tryEnqueue(value)
  expect(queue.tryDequeue()).toEqual({ kind: 'item', value: 'a' })
})

it('passes the value and reason to an inline discard handler', () => {
  new Queue<string>({
    onDiscard: (value, reason) => {
      expectTypeOf(value).toEqualTypeOf<string>()
      expectTypeOf(reason).toEqualTypeOf<DiscardReason>()
    },
  })
})

it('passes typed entries to an inline overflow strategy', () => {
  const queue = new Queue<string>({
    capacity: { count: 1 },
    overflow: ({ incoming, buffered }) => {
      expectTypeOf(incoming).toEqualTypeOf<QueueEntry<string>>()
      expectTypeOf(buffered).toEqualTypeOf<readonly QueueEntry<string>[]>()
      if (incoming.value === 'optional') return { kind: 'discard' }
      return { kind: 'evict', entries: buffered.filter(({ value }) => value !== incoming.value) }
    },
  })
  queue.tryEnqueue('a')
  expect(queue.tryEnqueue('b').kind).toBe('accepted')
  expect(queue.tryEnqueue('optional').kind).toBe('discarded')
})

it('infers the value from an annotated overflow strategy', () => {
  const overflow = ({ buffered }: QueueOverflow<number>): OverflowAction<number> => ({
    kind: 'evict',
    entries: buffered,
  })
  const queue = new Queue({ capacity: { count: 1 }, overflow })
  expectTypeOf(queue).toEqualTypeOf<Queue<number>>()
  queue.tryEnqueue(1)
  queue.tryEnqueue(2)
  expect(queue.tryDequeue()).toEqual({ kind: 'item', value: 2 })
})

it('gives a loop the value type, without awaiting queued promises', async () => {
  const queue = new Queue<Promise<number> | undefined>()
  expectTypeOf(queue.items({})).toEqualTypeOf<QueueIterator<Promise<number> | undefined>>()
  queue.tryEnqueue(Promise.resolve(1))
  queue.close()
  for await (const value of queue) {
    expectTypeOf(value).toEqualTypeOf<Promise<number> | undefined>()
    expect(value).toBeInstanceOf(Promise)
  }
})

it('has an error only on the events of a failed discard, scheduler or expiration', () => {
  new Queue<string>({
    onEvent: (event) => {
      if (
        event.type === 'discard.failed' ||
        event.type === 'scheduler.failed' ||
        event.type === 'expiration.failed'
      ) {
        expectTypeOf(event.error).toEqualTypeOf<unknown>()
      } else {
        // @ts-expect-error other events carry no error
        expectTypeOf(event.error)
      }
    },
  })
})

it('takes limits on a wait wherever it can wait, and limits on a value wherever it is offered', async () => {
  const time = createVirtualClock()
  const queue = new Queue<string>({ time })
  const item: ItemLimits = { lifetime: '1s', deadline: time.monotonicNow().add(Duration.hours(1)) }
  const options: EnqueueOptions = { maxWait: Duration.zero, item }
  expect(queue.tryEnqueue('a', { item })).toEqual({ kind: 'accepted' })
  expect(await queue.enqueue('b', options)).toEqual({ kind: 'accepted' })
  expect(await queue.dequeue({ maxWait: '1s' })).toEqual({ kind: 'item', value: 'a' })
  expect(await queue.items({ maxWait: '1s' }).next()).toEqual({ done: false, value: 'b' })
  // @ts-expect-error an immediate call never waits
  expect(queue.tryEnqueue('c', { maxWait: '1s' })).toEqual({ kind: 'accepted' })
  // @ts-expect-error only producers limit values
  expect(await queue.dequeue({ item })).toEqual({ kind: 'item', value: 'c' })
  // @ts-expect-error a number has no unit
  await expect(queue.dequeue({ maxWait: 5 })).rejects.toThrow(TypeError)
  const reason: unknown = new WaitExpiredError()
  if (WaitExpiredError.is(reason)) expectTypeOf(reason).toEqualTypeOf<WaitExpiredError>()
})

it('pairs the watermarks of each measure and weighs only what the queue does', async () => {
  const marks: Watermarks = { high: 2, low: 1 }
  const options: ReadinessOptions = { weight: 1, maxWait: '1s' }
  const queue = new Queue<string>({
    weight: (value) => {
      expectTypeOf(value).toEqualTypeOf<string>()
      return value.length
    },
    watermarks: { count: marks, weight: { high: 20, low: 10 } },
  })
  expectTypeOf(queue.whenReady(options)).toEqualTypeOf<Promise<void>>()
  expectTypeOf(queue.snapshot().intakePaused).toEqualTypeOf<boolean>()
  // @ts-expect-error each high mark needs a low one
  expect(() => new Queue<string>({ watermarks: { count: { high: 2 } } })).toThrow(TypeError)
  // @ts-expect-error there has to be a mark
  expect(() => new Queue<string>({ watermarks: {} })).toThrow(TypeError)
  // @ts-expect-error readiness holds no value that could expire
  await queue.whenReady({ item: { lifetime: '1s' } })
})

export function rejectedDrainUsage(drains: DrainController, abort: AbortController): void {
  // @ts-expect-error check that the participant was accepted before reading its registration
  expectTypeOf(drains.tryRegister().registration)
  // @ts-expect-error a signal belongs under a named option
  void drains.drain(abort.signal)
  // @ts-expect-error pass the signal, not its controller
  void drains.drain({ signal: abort })
  // @ts-expect-error only the controller issues registrations
  new Registration()
  // @ts-expect-error participants register themselves, so there is no number to set
  new DrainController(3)
}

it('narrows a registration and the result of a drain by their kinds', async () => {
  const drains = new DrainController({
    onEvent: (event) => expectTypeOf(event).toEqualTypeOf<DrainEvent>(),
  })
  const result = drains.tryRegister()
  expectTypeOf(result).toEqualTypeOf<RegisterResult>()
  if (result.kind !== 'registered') throw new Error('Expected a registration')
  expectTypeOf(result.registration).toEqualTypeOf<Registration>()
  result.registration.release()
  expectTypeOf(drains.snapshot()).toEqualTypeOf<DrainSnapshot>()
  const options: WaitOptions = {}
  const drained = await drains.drain(options)
  expectTypeOf(drained).toEqualTypeOf<DrainResult>()
  expectTypeOf(drained.kind).toEqualTypeOf<'drained' | 'resumed'>()
  expect(drained.kind).toBe('drained')
})

export function rejectedShutdownUsage(server: { close: () => object }): void {
  // @ts-expect-error a function that returns something else than a promise probably hides unfinished work
  new Shutdown({ ...budgets, stages: [{ server: () => server.close() }] })
  // @ts-expect-error cancelling alone does not tell when the component has finished
  new Shutdown({ ...budgets, stages: [{ server: { cancel: () => {} } }] })
  // @ts-expect-error both budgets depend on how long the host lets the process live
  new Shutdown({ grace: '10s', stages: [] })
  // @ts-expect-error stages are ordered, so they need an array
  new Shutdown({ ...budgets, stages: { server: () => {} } })
}

it('infers the names of components across all stages', async () => {
  type Name = 'server' | 'jobs' | 'database'
  const shutdown = new Shutdown({
    ...budgets,
    stages: [
      { server: () => {}, jobs: { stop: () => Promise.resolve(1), cancel: () => {} } },
      { database: () => Promise.resolve() },
    ],
    onEvent: (event) => expectTypeOf(event).toEqualTypeOf<ShutdownEvent<Name>>(),
  })
  const report = await shutdown.run()
  expectTypeOf(report).toEqualTypeOf<ShutdownReport<Name>>()
  if (report.kind === 'incomplete') expectTypeOf(report.stopping).toEqualTypeOf<readonly Name[]>()
  // @ts-expect-error a complete shutdown has nothing left
  else expectTypeOf(report.stopping)
  expectTypeOf((await shutdown.quiescence).kind).toEqualTypeOf<'complete'>()
  expect(report.kind).toBe('complete')
})

export function rejectedGateUsage(gate: Gate, abort: AbortController): void {
  // @ts-expect-error check that the request was admitted before reading its permit
  expectTypeOf(gate.tryAcquire().permit)
  // @ts-expect-error a weight belongs under a named option
  gate.tryAcquire(2)
  // @ts-expect-error a request that does not wait has nothing to interrupt
  gate.tryAcquire({ signal: abort.signal })
  // @ts-expect-error pass the signal, not its controller
  void gate.acquire({ signal: abort })
  // @ts-expect-error a duration needs a unit
  void gate.acquire({ maxWait: 50 })
  // @ts-expect-error the concurrency has no default
  new Gate({})
}

export const rejectedGateOptions: GateOptions[] = [
  // @ts-expect-error say whether the limit is a count or a weight
  { concurrency: 1, maxWaiting: 10 },
  // @ts-expect-error limits on waiting need at least one
  { concurrency: 1, maxWaiting: {} },
]

it('narrows the result of a request by its kind, and the reason of a rejection by its own', async () => {
  const gate = new Gate({
    concurrency: 1,
    onEvent: (event) => {
      expectTypeOf(event).toEqualTypeOf<GateEvent>()
      if (event.type === 'request.rejected') {
        expectTypeOf(event.reason).toEqualTypeOf<RejectionReason>()
      }
    },
  })
  const result = await gate.acquire({ maxWait: '1s' })
  expectTypeOf(result).toEqualTypeOf<AdmissionResult>()
  if (result.kind !== 'admitted') throw new Error('Expected a permit')
  expectTypeOf(result.permit).toEqualTypeOf<Permit>()
  const refused = gate.tryAcquire()
  if (refused.kind !== 'rejected') throw new Error('Expected a rejection')
  if (refused.reason.kind === 'queue-full') {
    expectTypeOf(refused.reason.limit).toEqualTypeOf<'count' | 'weight'>()
  }
  expectTypeOf(gate.snapshot()).toEqualTypeOf<GateSnapshot>()
  expect(refused.reason.kind).toBe('capacity')
})
