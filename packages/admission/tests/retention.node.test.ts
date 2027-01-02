/// <reference types="node" />
import { setFlagsFromString } from 'node:v8'
import { runInNewContext } from 'node:vm'
import { createCancellationScope } from '@resiliencejs/cancellation'
import { createVirtualClock } from '@resiliencejs/time/testing'
import { Duration } from '@resiliencejs/time'
import { expect, it } from 'vitest'
import { DrainController, Gate, Queue, type QueueScheduler } from '../src/index.js'
import { permitOf } from './permit-of.js'
import { join } from './join.js'

setFlagsFromString('--expose-gc')
const collectGarbage = runInNewContext('gc') as () => void

const selectFirst: QueueScheduler<object> = ({ eligible: [entry] }) =>
  entry === undefined ? { kind: 'wait' } : { kind: 'select', entry }

async function countRetained(references: readonly WeakRef<object>[]): Promise<number> {
  // A WeakRef keeps its target alive until the current job ends.
  await new Promise((resolve) => {
    setImmediate(resolve)
  })
  collectGarbage()
  return references.filter((reference) => reference.deref() !== undefined).length
}

it.each([
  ['producer', undefined],
  ['consumer', undefined],
  ['producer', { compare: () => 0 }],
  ['producer', { schedule: selectFirst }],
  ['consumer', { schedule: selectFirst }],
  ['producer', { fairBy: (value: object) => value }],
  ['consumer', { fairBy: (value: object) => value, schedule: selectFirst }],
] as const)(
  'releases values once delivered, when the %s came first with the order %o',
  async (first, order) => {
    const queue = new Queue<object>({ order })
    const count = 500
    const references: WeakRef<object>[] = []
    const wait = () => void queue.dequeue()
    if (first === 'consumer') for (let index = 0; index < count; index++) wait()
    for (let index = 0; index < count; index++) {
      const value = { index }
      references.push(new WeakRef(value))
      queue.tryEnqueue(value)
    }
    if (first === 'producer') {
      expect(await countRetained(references)).toBe(count)
      for (let index = 0; index < count; index++) wait()
    }
    expect(await countRetained(references)).toBeLessThanOrEqual(2)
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
  },
)

it('releases served waits while their signal and scope live on', async () => {
  const queue = new Queue<number>()
  const { signal } = new AbortController()
  const scope = createCancellationScope()
  const references = Array.from({ length: 500 }, () => {
    return new WeakRef(queue.dequeue({ signal, scope }))
  })
  expect(await countRetained(references)).toBe(500)
  for (const index of references.keys()) queue.tryEnqueue(index)
  expect(await countRetained(references)).toBeLessThanOrEqual(2)
  // Keep the sources reachable until the count is taken.
  expect([signal.aborted, scope.signal.aborted]).toEqual([false, false])
})

it('releases interrupted waits while the queue and signal live on', async () => {
  const queue = new Queue<object>()
  const references: WeakRef<object>[] = []
  const controllers = Array.from({ length: 500 }, () => new AbortController())
  const wait = (signal: AbortSignal) => {
    const delivery = queue.dequeue({ signal })
    delivery.catch(() => {})
    references.push(new WeakRef(delivery))
  }
  for (const { signal } of controllers) wait(signal)
  expect(await countRetained(references)).toBe(500)
  for (const controller of controllers) controller.abort()
  expect(await countRetained(references)).toBeLessThanOrEqual(2)
  expect(controllers.every(({ signal }) => signal.aborted)).toBe(true)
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

it('releases discarded values and iterators that were left while the queue lives on', async () => {
  const queue = new Queue<object>()
  const values: WeakRef<object>[] = []
  const iterators: WeakRef<object>[] = []
  for (let index = 0; index < 500; index++) {
    const iterator = queue.items()
    void iterator.next()
    void iterator.return()
    iterators.push(new WeakRef(iterator))
  }
  for (let index = 0; index < 500; index++) {
    const value = { index }
    values.push(new WeakRef(value))
    queue.tryEnqueue(value)
  }
  expect(await countRetained(values)).toBe(500)
  queue.dispose()
  expect(await countRetained(values)).toBeLessThanOrEqual(2)
  expect(await countRetained(iterators)).toBeLessThanOrEqual(2)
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
})

it.each(['close', 'dispose'] as const)(
  'releases waits that %s() ended while their signal lives on',
  async (end) => {
    const queue = new Queue<object>()
    const { signal } = new AbortController()
    const references = Array.from({ length: 500 }, () => {
      const delivery = queue.dequeue({ signal })
      delivery.catch(() => {})
      return new WeakRef(delivery)
    })
    expect(await countRetained(references)).toBe(500)
    queue[end]()
    expect(await countRetained(references)).toBeLessThanOrEqual(2)
    expect(signal.aborted).toBe(false)
  },
)

it('releases what interrupted producers wanted to enqueue while the queue and signals live on', async () => {
  const count = 500
  const queue = new Queue<object>({ capacity: { count: 1 }, waiters: { producers: count } })
  queue.tryEnqueue({})
  const values: WeakRef<object>[] = []
  const controllers = Array.from({ length: count }, () => new AbortController())
  const wait = (signal: AbortSignal) => {
    const value = {}
    values.push(new WeakRef(value))
    queue.enqueue(value, { signal }).catch(() => {})
  }
  for (const { signal } of controllers) wait(signal)
  expect(await countRetained(values)).toBe(count)
  for (const controller of controllers) controller.abort()
  expect(await countRetained(values)).toBeLessThanOrEqual(2)
  expect(controllers.every(({ signal }) => signal.aborted)).toBe(true)
  expect(queue.snapshot()).toMatchObject({ buffered: 1, waitingProducers: 0 })
})

it('releases waits of accepted producers while their signal and scope live on', async () => {
  const count = 500
  const queue = new Queue<number>({ capacity: { count: 1 }, waiters: { producers: count } })
  queue.tryEnqueue(-1)
  const { signal } = new AbortController()
  const scope = createCancellationScope()
  const waits = Array.from({ length: count }, (_, index) => {
    return new WeakRef(queue.enqueue(index, { signal, scope }))
  })
  expect(await countRetained(waits)).toBe(count)
  while (queue.tryDequeue().kind === 'item');
  expect(await countRetained(waits)).toBeLessThanOrEqual(2)
  // Keep the sources reachable until the count is taken.
  expect([signal.aborted, scope.signal.aborted]).toEqual([false, false])
})

it.each(['expired', 'delivered'] as const)(
  'releases %s values that had a lifetime while the queue lives on',
  async (how) => {
    const clock = createVirtualClock()
    const queue = new Queue<object>({ time: clock })
    const values = Array.from({ length: 500 }, (_, index) => {
      const value = { index }
      queue.tryEnqueue(value, { item: { lifetime: Duration.seconds(1 + (index % 7)) } })
      return new WeakRef(value)
    })
    // Keeps the timer pending, which must not hold on to the others.
    queue.tryEnqueue({}, { item: { lifetime: '1h' } })
    expect(await countRetained(values)).toBe(500)
    if (how === 'expired') clock.advanceBy(Duration.seconds(7))
    else for (const _ of values) queue.tryDequeue()
    expect(await countRetained(values)).toBeLessThanOrEqual(2)
    expect(queue.snapshot()).toMatchObject({ buffered: 1 })
    expect(clock.pendingTimerCount).toBe(1)
  },
)

it('releases waits that their maxWait ended while the queue and signal live on', async () => {
  const clock = createVirtualClock()
  const queue = new Queue<object>({ time: clock })
  const { signal } = new AbortController()
  const waits = Array.from({ length: 500 }, () => {
    const delivery = queue.dequeue({ signal, maxWait: '1s' })
    delivery.catch(() => {})
    return new WeakRef(delivery)
  })
  expect(await countRetained(waits)).toBe(500)
  clock.advanceBy(Duration.seconds(1))
  expect(await countRetained(waits)).toBeLessThanOrEqual(2)
  expect(signal.aborted).toBe(false)
})

it.each(['told', 'interrupted'] as const)(
  'releases waits for readiness that were %s while their signal and scope live on',
  async (how) => {
    const queue = new Queue<number>({ watermarks: { count: { high: 1, low: 0 } } })
    const { signal } = new AbortController()
    const scope = createCancellationScope()
    const waits: WeakRef<object>[] = []
    for (let round = 0; round < 50; round++) {
      queue.tryEnqueue(round)
      const controller = new AbortController()
      for (let index = 0; index < 10; index++) {
        const own = how === 'told' ? signal : controller.signal
        const wait = queue.whenReady({ signal: own, scope })
        wait.catch(() => {})
        waits.push(new WeakRef(wait))
      }
      expect(queue.snapshot()).toMatchObject({ waitingForReadiness: 10, intakePaused: true })
      if (how === 'interrupted') controller.abort()
      queue.tryDequeue()
      expect(queue.snapshot()).toMatchObject({ waitingForReadiness: 0, intakePaused: false })
    }
    expect(await countRetained(waits)).toBeLessThanOrEqual(2)
    expect([signal.aborted, scope.signal.aborted]).toEqual([false, false])
  },
)

it.each(['close', 'dispose'] as const)(
  'releases producers that gave up or met %s() under backpressure while the queue and sources live on',
  async (end) => {
    const clock = createVirtualClock()
    const queue = new Queue<{ readonly rank: number }>({
      capacity: { count: 8 },
      waiters: { producers: 200 },
      watermarks: { count: { high: 6, low: 2 } },
      order: { fairBy: ({ rank }) => rank % 3, priority: ({ rank }) => rank, ageByOneEvery: '1s' },
      time: clock,
    })
    const controllers = Array.from({ length: 200 }, () => new AbortController())
    const references: WeakRef<object>[] = []
    const track = (wait: Promise<unknown>) => {
      wait.catch(() => {})
      references.push(new WeakRef(wait))
    }
    const produce = (rank: number, signal: AbortSignal) => {
      const value = { rank }
      references.push(new WeakRef(value))
      track(queue.enqueue(value, { signal, item: { lifetime: Duration.seconds(1 + (rank % 5)) } }))
      track(queue.whenReady({ signal }))
    }
    for (const [rank, { signal }] of controllers.entries()) produce(rank, signal)
    expect(queue.snapshot()).toMatchObject({
      buffered: 8,
      waitingProducers: 192,
      waitingForReadiness: 195,
      intakePaused: true,
    })
    for (const [index, controller] of controllers.entries()) if (index % 2 === 0) controller.abort()
    clock.advanceBy(Duration.seconds(2))
    queue[end]()
    while (queue.tryDequeue().kind === 'item');
    expect(await countRetained(references)).toBeLessThanOrEqual(2)
    expect(clock.pendingTimerCount).toBe(0)
    expect(queue.snapshot()).toMatchObject({
      buffered: 0,
      waitingProducers: 0,
      waitingForReadiness: 0,
      activeGroups: 0,
    })
    expect(controllers.filter(({ signal }) => signal.aborted).length).toBe(100)
  },
)

it('releases registrations and waits of a drain while the controller and signals live on', async () => {
  const controller = new DrainController()
  const { signal } = new AbortController()
  const aborts = Array.from({ length: 500 }, () => new AbortController())
  const registrations: WeakRef<object>[] = []
  const waits: WeakRef<object>[] = []
  const wait = (source: AbortSignal) => {
    const drained = controller.drain({ signal: source })
    drained.catch(() => {})
    waits.push(new WeakRef(drained))
  }
  const cycle = () => {
    const registration = join(controller)
    registrations.push(new WeakRef(registration))
    wait(signal)
    registration.release()
    controller.resume()
  }
  for (let index = 0; index < 500; index++) cycle()
  expect(await countRetained(registrations)).toBeLessThanOrEqual(2)
  expect(await countRetained(waits)).toBeLessThanOrEqual(2)

  controller.tryRegister()
  waits.length = 0
  for (const source of aborts) wait(source.signal)
  expect(await countRetained(waits)).toBe(500)
  for (const source of aborts) source.abort()
  expect(await countRetained(waits)).toBeLessThanOrEqual(2)
  expect(controller.snapshot()).toEqual({ state: 'draining', participants: 1, cycle: 501 })
  expect(signal.aborted).toBe(false)
})

it('releases permits and requests of a gate while the gate and signals live on', async () => {
  const gate = new Gate({ concurrency: 1 })
  const { signal } = new AbortController()
  const permits: WeakRef<object>[] = []
  const waits: WeakRef<object>[] = []
  const wait = (source: AbortSignal) => {
    const result = gate.acquire({ signal: source })
    result.catch(() => {})
    waits.push(new WeakRef(result))
    return result
  }
  const pass = async () => {
    const owner = permitOf(gate.tryAcquire())
    const next = wait(signal)
    owner.release()
    const permit = permitOf(await next)
    permits.push(new WeakRef(owner), new WeakRef(permit))
    permit.release()
  }
  for (let index = 0; index < 500; index++) await pass()
  expect(await countRetained(permits)).toBeLessThanOrEqual(4)
  expect(await countRetained(waits)).toBeLessThanOrEqual(2)

  permitOf(gate.tryAcquire())
  waits.length = 0
  const aborts = Array.from({ length: 500 }, () => new AbortController())
  for (const source of aborts) void wait(source.signal).catch(() => {})
  expect(await countRetained(waits)).toBe(500)
  for (const source of aborts) source.abort()
  expect(await countRetained(waits)).toBeLessThanOrEqual(2)
  expect(gate.snapshot()).toMatchObject({ active: 1, waiting: 0 })
  expect(signal.aborted).toBe(false)
})
