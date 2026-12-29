import { createVirtualClock } from '@resiliencejs/time/testing'
import { lateClock, second } from './late-clock.js'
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
  pool.close()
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
