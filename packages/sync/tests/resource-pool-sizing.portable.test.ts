import { createVirtualClock } from '@resiliencejs/time/testing'
import type { TimeSource } from '@resiliencejs/time'
import { lateClock, second } from './late-clock.js'
import { microtasks } from './microtasks.js'
import { expect, it } from '@fixture/test-runner'
import { ResourcePool } from '../src/index.js'

it('warms to a target once and lends unfinished creations in arrival order', async () => {
  let calls = 0
  const pool = new ResourcePool({ max: 3, create: () => ++calls })
  const warming = pool.warmup(2)
  const first = pool.acquire()
  await Promise.all([warming, pool.warmup(2)])
  expect(calls).toBe(2)
  expect((await first).value).toBe(1)
  expect(pool.idle).toBe(1)
})

it('shrinks idle first, preserves owners and grows into waiting demand', async () => {
  let calls = 0
  const retired: number[] = []
  const pool = new ResourcePool({
    max: 3,
    create: () => ++calls,
    destroy(value) {
      retired.push(value)
    },
  })
  await pool.warmup(3)
  const a = await pool.acquire()
  const b = await pool.acquire()
  pool.resize(1)
  expect(retired).toEqual([1])
  const waiting = pool.acquire()
  expect(a.value).toBe(3)
  await a.release()
  expect(retired).toEqual([1, 3])
  expect(calls).toBe(3)
  pool.resize(2)
  expect(pool.creating).toBe(1)
  const c = await waiting
  expect(c.value).toBe(4)
  await b.release()
  await c.release()
  expect(pool.idle).toBe(2)
})

it('keeps callers queued when shrink retires their in-flight creations', async () => {
  let calls = 0
  const pool = new ResourcePool({ max: 2, create: () => ++calls })
  const a = pool.acquire()
  const b = pool.acquire()
  pool.resize(0)
  await Promise.resolve()
  await Promise.resolve()
  expect(pool.size).toBe(0)
  pool.resize(1)
  expect(pool.creating).toBe(1)
  await (await a).release()
  expect((await b).value).toBe(3)
})

it('arms one timer for the oldest return and cancels it when idle storage empties', async () => {
  const time = createVirtualClock()
  let calls = 0
  const retired: number[] = []
  const pool = new ResourcePool({
    max: 2,
    time,
    idleTimeout: '2s',
    create: () => ++calls,
    destroy(value) {
      retired.push(value)
    },
  })
  expect(time.pendingTimerCount).toBe(0)
  await pool.warmup(2)
  expect(time.pendingTimerCount).toBe(1)
  const lease = await pool.acquire()
  time.advanceBy(second)
  await lease.release()
  expect(time.pendingTimerCount).toBe(1)
  time.advanceBy(second)
  expect(retired).toEqual([1])
  expect(time.pendingTimerCount).toBe(1)
  const next = await pool.acquire()
  expect(time.pendingTimerCount).toBe(0)
  await next.release()
  pool.resize(0)
  time.advanceBy(second)
  expect(time.pendingTimerCount).toBe(0)
  expect(retired).toEqual([1, 2])
})

it('checks expiration before reuse even when timers never run', async () => {
  const { time, advance } = lateClock()
  let calls = 0
  const pool = new ResourcePool({ max: 1, time, idleTimeout: second, create: () => ++calls })
  await pool.warmup(1)
  advance()
  expect(await pool.use((value) => value)).toBe(2)
})

it('retires each slot once when expiry triggers a resize and a return during cleanup', async () => {
  const time = createVirtualClock()
  const cleanup = Promise.withResolvers<void>()
  const retired: number[] = []
  let calls = 0
  let release: () => void = () => {}
  const pool: ResourcePool<number> = new ResourcePool({
    max: 3,
    time,
    idleTimeout: second,
    create: () => ++calls,
    destroy(value) {
      retired.push(value)
      if (value === 1) {
        pool.resize(1)
        release()
      }
      return cleanup.promise
    },
  })
  await pool.warmup(3)
  const lease = await pool.acquire()
  release = () => {
    void lease.release()
  }
  time.advanceBy(second)
  expect(retired).toEqual([1, 2])
  expect(pool.size).toBe(3)
  expect(pool.idle).toBe(1)
  time.advanceBy(second)
  expect(retired).toEqual([1, 2, 3])
  expect(time.pendingTimerCount).toBe(0)
  const waiting = pool.acquire()
  expect(calls).toBe(3)
  cleanup.resolve()
  const next = await waiting
  expect(next.value).toBe(4)
  expect(pool.size).toBe(1)
  await next.release()
  await pool.close()
  expect(time.pendingTimerCount).toBe(0)
})

it('rejects invalid durations at construction and reports warmup failure without retry', async () => {
  const failure = new Error('offline')
  const create = (): number => {
    throw failure
  }
  expect(() => new ResourcePool({ max: 1, create, idleTimeout: 'later' })).toThrow()
  const pool = new ResourcePool({ max: 1, create })
  await expect(pool.warmup(1)).rejects.toBe(failure)
  expect(pool.size).toBe(0)
})

it('withdraws all excess idle resources before cleanup can borrow one', async () => {
  let calls = 0
  let waiting: Promise<number> | undefined
  const pool: ResourcePool<number> = new ResourcePool({
    max: 2,
    create: () => ++calls,
    destroy() {
      waiting ??= pool.use((value) => value)
    },
  })
  await pool.warmup(2)
  pool.resize(0)
  expect(pool.pending).toBe(1)
  pool.resize(1)
  expect(await waiting).toBe(3)
})

it('retires remaining idle excess if a failed destruction consumes the last slot', async () => {
  let calls = 0
  const failure = new Error('still open')
  const pool = new ResourcePool({
    max: 2,
    create: () => ++calls,
    destroy(value) {
      if (value === 2) return Promise.reject(failure)
      return Promise.resolve()
    },
  })
  await pool.warmup(2)
  pool.resize(1)
  await Promise.resolve()
  expect(pool.destructionFailures.map(({ error }) => error)).toEqual([failure])
  expect(pool.idle).toBe(0)
})

it('assigns a spare warmup creation when shrink displaces the first creation', async () => {
  const spare = Promise.withResolvers<number>()
  const controller = new AbortController()
  let calls = 0
  let signal: AbortSignal | undefined
  const pool = new ResourcePool({
    max: 2,
    create(context) {
      if (++calls === 1) return 1
      signal = context.signal
      return spare.promise
    },
  })
  const waiting = pool.acquire({ signal: controller.signal })
  const warming = pool.warmup(2)
  pool.resize(0)
  await Promise.resolve()
  controller.abort('left')
  await expect(waiting).rejects.toBe('left')
  spare.resolve(2)
  await warming
  expect(signal?.aborted).toBe(true)
})

it('returns a candidate interrupted while cancelling the idle timer', async () => {
  const clock = createVirtualClock()
  const controller = new AbortController()
  const pool = new ResourcePool({
    max: 1,
    create: () => 1,
    idleTimeout: second,
    time: {
      monotonicNow: () => clock.monotonicNow(),
      schedule(delay, callback) {
        const timer = clock.schedule(delay, callback)
        return {
          cancel() {
            timer.cancel()
            controller.abort('left')
          },
        }
      },
    },
  })
  await pool.warmup(1)
  await expect(pool.acquire({ signal: controller.signal })).rejects.toBe('left')
  expect(pool.idle).toBe(1)
  expect(clock.pendingTimerCount).toBe(1)
  await pool.close()
})

it('preserves an existing reservation across a pause and retires it on return', async () => {
  const pool = new ResourcePool({ max: 1, create: () => 1 })
  const lease = await pool.acquire()
  const waiting = pool.acquire()
  const returned = lease.release()
  pool.resize(0)
  await returned
  const reserved = await waiting
  expect(reserved.value).toBe(1)
  await reserved.release()
  expect(pool.size).toBe(0)
})

it('reserves a retired slot before timer cancellation can reenter close()', async () => {
  const base = lateClock()
  const destruction = Promise.withResolvers<void>()
  let cancelAction = () => {}
  const time: TimeSource = {
    ...base.time,
    schedule: (delay, callback) => {
      const handle = base.time.schedule(delay, callback)
      return {
        cancel() {
          handle.cancel()
          cancelAction()
        },
      }
    },
  }
  let closeStarted: Promise<void> | undefined
  const pool: ResourcePool<number> = new ResourcePool({
    max: 1,
    time,
    idleTimeout: second,
    create: () => 1,
    destroy: () => destruction.promise,
  })
  await pool.warmup(1)
  base.advance()

  try {
    cancelAction = () => {
      closeStarted ??= pool.close()
    }
    // Retiring the expired resource during acquire disarms the idle timer inside #retire.
    void pool.acquire().catch(() => {})
    await microtasks(10)
    expect(closeStarted).toBeDefined()
    let settled = false
    void closeStarted?.then(() => {
      settled = true
    })
    await microtasks(5)
    expect(settled).toBe(false)
    expect(pool.destroying).toBe(1)
    destruction.resolve()
    await closeStarted
    expect(pool.size).toBe(0)
  } finally {
    destruction.resolve()
  }
})

it('reserves a retired slot before timer cancellation can reenter acquire()', async () => {
  const base = lateClock()
  const destruction = Promise.withResolvers<void>()
  const factory = Promise.withResolvers<number>()
  let cancelAction = () => {}
  let creates = 0
  const time: TimeSource = {
    ...base.time,
    schedule: (delay, callback) => {
      const handle = base.time.schedule(delay, callback)
      return {
        cancel() {
          handle.cancel()
          cancelAction()
        },
      }
    },
  }
  const pool: ResourcePool<number> = new ResourcePool({
    max: 1,
    time,
    idleTimeout: second,
    create: () => {
      creates++
      return creates === 1 ? 1 : factory.promise
    },
    destroy: () => destruction.promise,
  })
  await pool.warmup(1)
  base.advance()

  cancelAction = () => {
    void pool.acquire().catch(() => {})
  }
  try {
    void pool.acquire().catch(() => {})
    await microtasks(10)
    expect(pool.size).toBeLessThanOrEqual(1)
    expect(pool.creating).toBe(0)
  } finally {
    destruction.resolve()
    factory.resolve(2)
    await pool.close()
  }
})
