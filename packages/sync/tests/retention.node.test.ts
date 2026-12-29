/// <reference types="node" />
import { setFlagsFromString } from 'node:v8'
import { runInNewContext } from 'node:vm'
import { createCancellationScope, type CancellationScope } from '@resiliencejs/cancellation'
import { start } from '@resiliencejs/execution'
import { expect, it } from 'vitest'
import {
  AsyncSignal,
  Barrier,
  CountdownLatch,
  KeyedSemaphore,
  ResourcePool,
  Semaphore,
  Singleflight,
  TaskGroup,
  type CreateContext,
  type Permit,
} from '../src/index.js'

setFlagsFromString('--expose-gc')
const collectGarbage = runInNewContext('gc') as () => void

async function countRetained(references: readonly WeakRef<object>[]): Promise<number> {
  // A WeakRef keeps its target alive until the current job ends.
  await new Promise((resolve) => {
    setImmediate(resolve)
  })
  collectGarbage()
  return references.filter((reference) => reference.deref() !== undefined).length
}

it.each([
  ['set', false],
  ['set', true],
  ['interrupt', false],
  ['interrupt', true],
] as const)(
  'releases waits ended by %s while the signals and scope live on (autoReset: %s)',
  async (ending, autoReset) => {
    const ready = new AsyncSignal({ autoReset })
    const { signal } = new AbortController()
    const parent = createCancellationScope()
    const wait = () => {
      const scope = createCancellationScope({ parent })
      const pending = ready.wait({ signal, scope: ending === 'set' ? parent : scope })
      // Observe the rejection without keeping the promise.
      pending.catch(() => {})
      return { scope, reference: new WeakRef(pending) }
    }
    const waits = Array.from({ length: 500 }, wait)
    const references = waits.map(({ reference }) => reference)
    expect(await countRetained(references)).toBe(500)

    // Without automatic reset, the first set wakes them all.
    if (ending === 'set') for (const _ of waits) ready.set()
    for (const { scope } of waits.splice(0)) scope.cancel()
    expect(await countRetained(references)).toBeLessThanOrEqual(2)
    // Keep the owners reachable until the count is taken.
    expect([signal.aborted, parent.signal.aborted]).toEqual([false, false])
    ready.close()
  },
)

it('releases a cancellation storm while the signal and interruption sources live on', async () => {
  const ready = new AsyncSignal()
  const references: WeakRef<object>[] = []
  const sources: { readonly interrupt: () => void }[] = []
  const count = 1_000
  for (let index = 0; index < count; index += 1) {
    let pending: Promise<void>
    let source: { readonly interrupt: () => void }
    if (index % 2 === 0) {
      const controller = new AbortController()
      pending = ready.wait({ signal: controller.signal })
      source = {
        interrupt: () => {
          controller.abort(index)
        },
      }
    } else {
      const scope: CancellationScope = createCancellationScope()
      pending = ready.wait({ scope })
      source = {
        interrupt: () => {
          scope.cancel(index)
        },
      }
    }
    pending.catch(() => {})
    references.push(new WeakRef(pending))
    sources.push(source)
  }
  for (const source of sources) source.interrupt()
  expect(await countRetained(references)).toBeLessThanOrEqual(2)
  // Keep the owners reachable until the count is taken.
  expect(sources).toHaveLength(count)
  ready.set()
  await ready.wait()
  ready.close()
})

it.each(['fulfillment', 'interruption'] as const)(
  'releases semaphore waits ended by %s while the semaphore, signal and scope live on',
  async (ending) => {
    const semaphore = new Semaphore(1)
    const owner = await semaphore.acquire()
    const { signal } = new AbortController()
    const parent = createCancellationScope()
    const wait = () => {
      const scope = createCancellationScope({ parent })
      const options = { signal, scope: ending === 'fulfillment' ? parent : scope }
      const pending = semaphore.run(() => {}, options)
      // Observe the rejection without keeping the promise.
      pending.catch(() => {})
      return { scope, reference: new WeakRef(pending) }
    }
    const waits = Array.from({ length: 500 }, wait)
    const references = waits.map(({ reference }) => reference)
    expect(await countRetained(references)).toBe(500)

    if (ending === 'fulfillment') {
      owner.release()
      await semaphore.run(() => {})
    }
    for (const { scope } of waits.splice(0)) scope.cancel()
    expect(await countRetained(references)).toBeLessThanOrEqual(2)
    // Keep the owners reachable until the count is taken.
    expect([signal.aborted, parent.signal.aborted]).toEqual([false, false])
    expect(semaphore.inUse).toBe(ending === 'fulfillment' ? 0 : 1)
  },
)

it.each(['release', 'interruption', 'closure'] as const)(
  'releases the object keys of a keyed semaphore after %s while everything else lives on',
  async (ending) => {
    const semaphore = new KeyedSemaphore<object>(3)
    const controller = new AbortController()
    const { signal } = new AbortController()
    const permits: Permit[] = []
    const waits: Promise<unknown>[] = []
    const use = () => {
      const key = {}
      for (const weight of [1, 2]) {
        const permit = semaphore.tryAcquire(key, { weight })
        if (!permit) throw new Error('Expected free capacity')
        permits.push(permit)
      }
      const options = { signal: ending === 'interruption' ? controller.signal : signal }
      const wait = semaphore.run(key, () => {}, options)
      wait.catch(() => {})
      waits.push(wait)
      return new WeakRef(key)
    }
    const references = Array.from({ length: 500 }, use)
    expect(await countRetained(references)).toBe(500)

    if (ending === 'interruption') controller.abort('stopped')
    if (ending === 'closure') semaphore.close()
    for (const permit of permits) permit.release()
    await Promise.allSettled(waits)
    expect(semaphore.size).toBe(0)
    expect(await countRetained(references)).toBeLessThanOrEqual(2)
    // Keep the owners reachable until the count is taken.
    expect([permits.length, waits.length, signal.aborted]).toEqual([1_000, 500, false])
    expect(semaphore.closed).toBe(ending === 'closure')
  },
)

it.each(['opening', 'interruption'] as const)(
  'releases latch waits ended by %s while the latch, signal and scope live on',
  async (ending) => {
    const latch = new CountdownLatch(1)
    const { signal } = new AbortController()
    const parent = createCancellationScope()
    const wait = () => {
      const scope = createCancellationScope({ parent })
      const pending = latch.wait({ signal, scope: ending === 'opening' ? parent : scope })
      // Observe the rejection without keeping the promise.
      pending.catch(() => {})
      return { scope, reference: new WeakRef(pending) }
    }
    const waits = Array.from({ length: 500 }, wait)
    const references = waits.map(({ reference }) => reference)
    expect(await countRetained(references)).toBe(500)

    if (ending === 'opening') latch.countDown()
    for (const { scope } of waits.splice(0)) scope.cancel()
    expect(await countRetained(references)).toBeLessThanOrEqual(2)
    // Keep the owners reachable until the count is taken.
    expect([signal.aborted, parent.signal.aborted]).toEqual([false, false])
    expect(latch.remaining).toBe(ending === 'opening' ? 0 : 1)
  },
)

it.each(['completion', 'interruption', 'reset'] as const)(
  'releases arrivals ended by %s while the barrier, signal and scope live on',
  async (ending) => {
    const barrier = new Barrier(501)
    const { signal } = new AbortController()
    const scope = createCancellationScope()
    const arrive = () => {
      const pending = barrier.arriveAndWait({ signal, scope })
      // Observe the rejection without keeping the promise.
      pending.catch(() => {})
      return new WeakRef(pending)
    }
    const references = Array.from({ length: 500 }, arrive)
    expect(await countRetained(references)).toBe(500)

    if (ending === 'reset') barrier.reset()
    else {
      const last = AbortSignal.abort('stopped')
      const options = ending === 'interruption' ? { signal: last } : undefined
      await Promise.allSettled([barrier.arriveAndWait(options)])
    }
    expect(await countRetained(references)).toBeLessThanOrEqual(2)
    // Keep the owners reachable until the count is taken.
    expect([signal.aborted, scope.signal.aborted]).toEqual([false, false])
    expect(barrier.broken).toBe(ending === 'interruption')
  },
)

it.each(['spawned', 'tracked'] as const)(
  'releases successful %s children and their values while another child remains live',
  async (kind) => {
    const group = new TaskGroup()
    const gate = Promise.withResolvers<void>()
    void group.spawn(() => gate.promise)
    const references: WeakRef<object>[] = []
    for (let index = 0; index < 500; index++) {
      const work = (): object => ({ index })
      const child = kind === 'spawned' ? group.spawn(work) : group.track(() => start(work))
      references.push(new WeakRef(child), new WeakRef(await child))
    }
    // The engine can hold on to the last few children, with two references each. A leak would keep 500 or more.
    expect(await countRetained(references)).toBeLessThan(50)
    gate.resolve()
    await group.join()
  },
)

it.each(['fulfillment', 'interruption', 'failure', 'closure'] as const)(
  'releases pool waits ended by %s while the pool, factory contexts and signal live on',
  async (ending) => {
    const { signal } = new AbortController()
    const parent = createCancellationScope()
    const settle: { readonly succeed: (value: number) => void; readonly fail: () => void }[] = []
    const contexts: unknown[] = []
    const pool = new ResourcePool<number>({
      max: 250,
      create: (context) => {
        contexts.push(context)
        const { promise, resolve, reject } = Promise.withResolvers<number>()
        settle.push({ succeed: resolve, fail: () => reject(new Error('refused')) })
        return promise
      },
    })
    const wait = () => {
      const scope = createCancellationScope({ parent })
      const pending = pool.use(() => {}, { signal, scope })
      // Observe the rejection without keeping the promise.
      pending.catch(() => {})
      return { scope, reference: new WeakRef(pending) }
    }
    const waits = Array.from({ length: 500 }, wait)
    const references = waits.map(({ reference }) => reference)
    expect(await countRetained(references)).toBe(500)

    if (ending === 'closure') void pool.close()
    if (ending === 'interruption') for (const { scope } of waits) scope.cancel()
    // Failed creations are replaced for the callers still waiting, so this grows as it runs.
    for (let index = 0; index < settle.length; index++) {
      if (ending === 'failure') settle[index]?.fail()
      else settle[index]?.succeed(index)
      await new Promise((resolve) => {
        setImmediate(resolve)
      })
    }
    expect(pool.pending).toBe(0)
    expect(await countRetained(references)).toBeLessThanOrEqual(2)
    // Keep the owners reachable until the count is taken.
    expect([signal.aborted, parent.signal.aborted]).toEqual([false, false])
    expect(contexts).toHaveLength(ending === 'failure' ? 500 : 250)
    for (const { scope } of waits) scope.dispose()
  },
)

it.each(['success', 'failure'] as const)(
  'releases the keys and outcomes of flights after %s while everything else lives on',
  async (ending) => {
    const flights = new Singleflight<object, object>()
    const { signal } = new AbortController()
    const scope = createCancellationScope()
    const gate = Promise.withResolvers<void>()
    const references: WeakRef<object>[] = []
    const share = () => {
      const [key, outcome] = [{}, {}]
      const load = async () => {
        await gate.promise
        if (ending === 'failure') throw outcome
        return outcome
      }
      for (const options of [undefined, { signal }, { scope }]) {
        const wait = flights.run(key, load, options)
        // Observe the rejection without keeping the promise.
        wait.catch(() => {})
        references.push(new WeakRef(wait))
      }
      references.push(new WeakRef(key), new WeakRef(outcome))
    }
    for (let index = 0; index < 200; index++) share()
    expect(await countRetained(references)).toBe(1_000)
    gate.resolve()
    // The engine can hold on to the last few flights, with five references each. A leak would keep 200.
    expect(await countRetained(references)).toBeLessThan(50)
    // Keep the owners reachable until the count is taken.
    expect([signal.aborted, scope.signal.aborted]).toEqual([false, false])
    expect(await flights.run({}, () => signal)).toBe(signal)
  },
)

it('releases callers who leave a flight that never finishes', async () => {
  const flights = new Singleflight<string, void>()
  const { promise } = Promise.withResolvers<void>()
  void flights.run('stuck', () => promise)
  const controller = new AbortController()
  const join = () => {
    const wait = flights.run('stuck', () => promise, { signal: controller.signal })
    wait.catch(() => {})
    return new WeakRef(wait)
  }
  const references = Array.from({ length: 500 }, join)
  expect(await countRetained(references)).toBe(500)
  controller.abort('left')
  expect(await countRetained(references)).toBeLessThanOrEqual(2)
  // Keep the flight reachable until the count is taken.
  expect(flights).toBeInstanceOf(Singleflight)
})

it('releases the resources of a warmup while a factory keeps its context', async () => {
  const contexts: CreateContext[] = []
  const references: WeakRef<object>[] = []
  const pool = new ResourcePool<object>({
    max: 500,
    create: (context) => {
      contexts.push(context)
      const resource = {}
      references.push(new WeakRef(resource))
      return resource
    },
  })
  await pool.warmup(500)
  await pool.close()
  expect(await countRetained(references)).toBeLessThan(50)
  // Keep the contexts reachable until the count is taken.
  expect(contexts).toHaveLength(500)
})
