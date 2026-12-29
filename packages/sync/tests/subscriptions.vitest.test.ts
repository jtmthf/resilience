import { createCancellationScope } from '@resiliencejs/cancellation'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import {
  AsyncSignal,
  Barrier,
  CountdownLatch,
  ResourcePool,
  Semaphore,
  Singleflight,
} from '../src/index.js'

function spyOnHost() {
  return {
    // Every subscription to a signal composes it first (ADR 0007).
    compose: vi.spyOn(AbortSignal, 'any'),
    timer: vi.spyOn(globalThis, 'setTimeout'),
    monotonic: vi.spyOn(performance, 'now'),
  }
}

let host: ReturnType<typeof spyOnHost>

beforeEach(() => {
  host = spyOnHost()
})

afterEach(() => vi.restoreAllMocks())

function expectHostUnused(): void {
  for (const spy of Object.values(host)) expect(spy).not.toHaveBeenCalled()
}

it('subscribes to nothing when a wait cannot be interrupted or never pends', async () => {
  const ready = new AsyncSignal()
  const { signal } = new AbortController()
  const scope = createCancellationScope()
  const plain = ready.wait()
  await expect(ready.wait({ signal: AbortSignal.abort('stopped') })).rejects.toBe('stopped')
  ready.set()
  await plain
  await ready.wait({ signal, scope })
  ready.close()
  await expect(ready.wait({ signal, scope })).rejects.toMatchObject({ code: 'ERR_CLOSED' })
  expectHostUnused()
})

it('waits on a scope without a host subscription or timer', async () => {
  const ready = new AsyncSignal()
  const scope = createCancellationScope()
  const waits = [ready.wait({ scope }), ready.wait({ scope })]
  ready.set()
  await Promise.all(waits)
  expectHostUnused()
})

it.each(['set', 'close', 'dispose', 'interrupt'] as const)(
  'detaches from the signal before %s returns',
  async (ending) => {
    const ready = new AsyncSignal()
    const { signal } = new AbortController()
    const scope = createCancellationScope()
    const composed = new AbortController().signal
    host.compose.mockReturnValue(composed)
    const subscribe = vi.spyOn(composed, 'addEventListener')
    const unsubscribe = vi.spyOn(composed, 'removeEventListener')
    const waits = [ready.wait({ signal, scope }), ready.wait({ signal, scope })]
    expect(host.compose).toHaveBeenCalledExactlyOnceWith([signal])
    expect(subscribe).toHaveBeenCalledOnce()
    expect(unsubscribe).not.toHaveBeenCalled()
    const endings = {
      set: () => ready.set(),
      close: () => ready.close(),
      dispose: () => ready[Symbol.dispose](),
      interrupt: () => scope.cancel(),
    }
    endings[ending]()
    expect(unsubscribe).toHaveBeenCalledOnce()
    await Promise.allSettled(waits)
  },
)

it('detaches from the signal of the one waiter that an automatic reset wakes', async () => {
  const ready = new AsyncSignal({ autoReset: true })
  const composed = [new AbortController().signal, new AbortController().signal]
  const detached = composed.map((signal) => vi.spyOn(signal, 'removeEventListener'))
  for (const signal of composed) host.compose.mockReturnValueOnce(signal)
  const waits = composed.map(() => ready.wait({ signal: new AbortController().signal }))
  ready.set()
  expect(detached.map((spy) => spy.mock.calls.length)).toEqual([1, 0])
  ready.set()
  expect(detached.map((spy) => spy.mock.calls.length)).toEqual([1, 1])
  await Promise.all(waits)
})

it('uses no host subscription or timer for a semaphore wait without a signal or that never pends', async () => {
  const semaphore = new Semaphore(1)
  const { signal } = new AbortController()
  const scope = createCancellationScope()
  const owner = await semaphore.acquire({ signal, scope })
  const next = semaphore.acquire()
  const scoped = semaphore.acquire({ scope })
  owner.release()
  ;(await next).release()
  ;(await scoped).release()
  await semaphore.run(() => {}, { signal, scope })
  semaphore.close()
  await expect(semaphore.acquire({ signal, scope })).rejects.toMatchObject({ code: 'ERR_CLOSED' })
  expectHostUnused()
})

it.each(['fulfillment', 'close', 'interrupt'] as const)(
  'detaches from the signal once a semaphore wait ends by %s',
  async (ending) => {
    const semaphore = new Semaphore(1)
    const owner = await semaphore.acquire()
    const { signal } = new AbortController()
    const scope = createCancellationScope()
    const composed = new AbortController().signal
    host.compose.mockReturnValue(composed)
    const subscribe = vi.spyOn(composed, 'addEventListener')
    const unsubscribe = vi.spyOn(composed, 'removeEventListener')
    const wait = semaphore.acquire({ signal, scope })
    expect(subscribe).toHaveBeenCalledOnce()
    expect(unsubscribe).not.toHaveBeenCalled()
    if (ending === 'close') semaphore.close()
    else if (ending === 'interrupt') scope.cancel()
    else {
      owner.release()
      await wait
    }
    expect(unsubscribe).toHaveBeenCalledOnce()
    await Promise.allSettled([wait])
  },
)

it('uses no host subscription or timer for a latch wait without a signal or that never pends', async () => {
  const latch = new CountdownLatch(1)
  const { signal } = new AbortController()
  const scope = createCancellationScope()
  const waits = [latch.wait(), latch.wait({ scope })]
  latch.countDown()
  await Promise.all(waits)
  await latch.wait({ signal, scope })
  expectHostUnused()
})

it.each(['countDown', 'close', 'interrupt'] as const)(
  'detaches from the signal once a latch wait ends by %s',
  async (ending) => {
    const latch = new CountdownLatch(1)
    const { signal } = new AbortController()
    const scope = createCancellationScope()
    const composed = new AbortController().signal
    host.compose.mockReturnValue(composed)
    const subscribe = vi.spyOn(composed, 'addEventListener')
    const unsubscribe = vi.spyOn(composed, 'removeEventListener')
    const wait = latch.wait({ signal, scope })
    expect(subscribe).toHaveBeenCalledOnce()
    expect(unsubscribe).not.toHaveBeenCalled()
    if (ending === 'interrupt') scope.cancel()
    else latch[ending]()
    expect(unsubscribe).toHaveBeenCalledOnce()
    await Promise.allSettled([wait])
  },
)

it('uses no host subscription or timer for an arrival without a signal or that never pends', async () => {
  const barrier = new Barrier(3)
  const { signal } = new AbortController()
  const scope = createCancellationScope()
  await Promise.all([
    barrier.arriveAndWait(),
    barrier.arriveAndWait({ scope }),
    barrier.arriveAndWait({ signal, scope }),
  ])
  barrier.close()
  await expect(barrier.arriveAndWait({ signal, scope })).rejects.toMatchObject({
    code: 'ERR_CLOSED',
  })
  expectHostUnused()
})

it.each(['completion', 'reset', 'close', 'interrupt', 'peer'] as const)(
  'detaches from the signal once an arrival ends by %s',
  async (ending) => {
    const barrier = new Barrier(3)
    const { signal } = new AbortController()
    const scope = createCancellationScope()
    const peer = createCancellationScope()
    const composed = new AbortController().signal
    host.compose.mockReturnValue(composed)
    const subscribe = vi.spyOn(composed, 'addEventListener')
    const unsubscribe = vi.spyOn(composed, 'removeEventListener')
    const arrivals = [
      barrier.arriveAndWait({ signal, scope }),
      barrier.arriveAndWait({ scope: peer }),
    ]
    expect(subscribe).toHaveBeenCalledOnce()
    expect(unsubscribe).not.toHaveBeenCalled()
    if (ending === 'completion') arrivals.push(barrier.arriveAndWait())
    else if (ending === 'interrupt') scope.cancel()
    else if (ending === 'peer') peer.cancel()
    else barrier[ending]()
    expect(unsubscribe).toHaveBeenCalledOnce()
    await Promise.allSettled(arrivals)
  },
)

it('uses no host subscription, timer or controller for a pool wait that never pends', async () => {
  const pool = new ResourcePool({ max: 1, create: () => 'a' })
  const { signal } = new AbortController()
  const scope = createCancellationScope()
  const controller = vi.spyOn(globalThis, 'AbortController')
  const owner = await pool.acquire({ scope })
  const next = pool.use((value) => value)
  await owner.release()
  expect(await next).toBe('a')
  expect(await pool.use((value) => value, { signal, scope })).toBe('a')
  expect(controller).not.toHaveBeenCalled()
  void pool.close()
  await expect(pool.acquire({ signal, scope })).rejects.toMatchObject({ code: 'ERR_CLOSED' })
  expectHostUnused()
})

it.each(['fulfillment', 'failure', 'close', 'interrupt'] as const)(
  'detaches from the signal once a pool wait ends by %s',
  async (ending) => {
    const creation = Promise.withResolvers<string>()
    const pool = new ResourcePool({ max: 1, create: () => creation.promise })
    const { signal } = new AbortController()
    const scope = createCancellationScope()
    const composed = new AbortController().signal
    host.compose.mockReturnValue(composed)
    const subscribe = vi.spyOn(composed, 'addEventListener')
    const unsubscribe = vi.spyOn(composed, 'removeEventListener')
    const wait = pool.acquire({ signal, scope })
    expect(subscribe).toHaveBeenCalledOnce()
    expect(unsubscribe).not.toHaveBeenCalled()
    if (ending === 'close') void pool.close()
    else if (ending === 'interrupt') scope.cancel()
    else if (ending === 'failure') creation.reject(new Error('refused'))
    else creation.resolve('a')
    await Promise.allSettled([wait])
    expect(unsubscribe).toHaveBeenCalledOnce()
  },
)

it('uses no host subscription or timer for a flight whose callers have no signal', async () => {
  const flights = new Singleflight<string, string>()
  const scope = createCancellationScope()
  await Promise.all([flights.run('ada', () => 'Ada'), flights.run('ada', () => 'Ada', { scope })])
  const closing = flights.close()
  const { signal } = new AbortController()
  await expect(flights.run('ada', () => 'Ada', { signal, scope })).rejects.toMatchObject({
    code: 'ERR_CLOSED',
  })
  await closing
  expectHostUnused()
})

it.each(['success', 'failure', 'interruption', 'close'] as const)(
  'detaches from the signal once a shared wait ends by %s',
  async (ending) => {
    const flights = new Singleflight<string, string>()
    const gate = Promise.withResolvers<string>()
    const { signal } = new AbortController()
    const scope = createCancellationScope()
    const composed = new AbortController().signal
    host.compose.mockReturnValue(composed)
    const subscribe = vi.spyOn(composed, 'addEventListener')
    const unsubscribe = vi.spyOn(composed, 'removeEventListener')
    const wait = flights.run('ada', () => gate.promise, { signal, scope })
    expect(subscribe).toHaveBeenCalledOnce()
    expect(unsubscribe).not.toHaveBeenCalled()
    const closing = ending === 'close' ? flights.close() : undefined
    if (ending === 'success') gate.resolve('Ada')
    else if (ending === 'failure') gate.reject('unavailable')
    else if (ending === 'interruption') scope.cancel()
    await Promise.allSettled([wait])
    if (closing !== undefined) {
      expect(unsubscribe).toHaveBeenCalledOnce()
      gate.resolve('Ada')
      await closing
    }
    expect(unsubscribe).toHaveBeenCalledOnce()
  },
)
