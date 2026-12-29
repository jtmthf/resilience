import { microtasks } from './microtasks.js'
import { expect, it } from '@fixture/test-runner'
import { Lease, LeaseReleasedError, ResourcePool } from '../src/index.js'

it('creates lazily and returns a resource exactly once', async () => {
  let calls = 0
  const pool = new ResourcePool({ max: 1, create: () => ({ id: ++calls }) })
  expect(calls).toBe(0)
  const lease = await pool.acquire()
  const value = lease.value
  expect(lease.released).toBe(false)
  const release = lease.release()
  expect(release).toBeInstanceOf(Promise)
  expect(lease.released).toBe(true)
  expect(() => lease.value).toThrow(LeaseReleasedError)
  await release
  await using next = await pool.acquire()
  await lease.release()
  expect(next.value).toBe(value)
  expect(calls).toBe(1)
})

it('requires a positive maximum and an issuer', () => {
  for (const max of [0, -1, 1.5, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    expect(() => new ResourcePool({ max, create: () => 1 })).toThrow(RangeError)
  }
  expect(() => {
    Reflect.construct(Lease, [])
  }).toThrow(TypeError)
})

it('keeps the lease through callback settlement even after attempted release', async () => {
  const pool = new ResourcePool({ max: 1, create: () => Promise.resolve({}) })
  const started = Promise.withResolvers<Lease<object>>()
  const end = Promise.withResolvers<number>()
  const result = pool.use(async (value, lease) => {
    await lease.release()
    await lease[Symbol.asyncDispose]()
    expect(lease.value).toBe(value)
    started.resolve(lease)
    return end.promise
  })
  const first = await started.promise
  const resource = first.value
  let entered = false
  const next = pool.use((value) => {
    entered = true
    return value
  })
  await Promise.resolve()
  await Promise.resolve()
  expect(entered).toBe(false)
  end.resolve(42)
  expect(await result).toBe(42)
  expect(first.released).toBe(true)
  expect(await next).toBe(resource)
})

it('retires invalid resources once using the most specific cleanup', async () => {
  const calls: string[] = []
  const both = {
    [Symbol.dispose]() {
      calls.push('sync')
    },
    [Symbol.asyncDispose]() {
      calls.push('async')
      return Promise.resolve()
    },
  }
  for (const options of [
    {
      create: () => both,
      destroy: () => {
        calls.push('explicit')
      },
    },
    { create: () => both },
    { create: () => ({ [Symbol.dispose]: both[Symbol.dispose] }) },
    { create: () => undefined },
  ]) {
    const pool = new ResourcePool<unknown>({ max: 1, ...options })
    const lease = await pool.acquire()
    const value = lease.value
    lease.invalidate()
    lease.invalidate()
    expect(lease.value).toBe(value)
    await lease.release()
    lease.invalidate()
    await lease.release()
  }
  expect(calls).toEqual(['explicit', 'async', 'sync'])
})

it('counts a slot throughout creation and destruction', async () => {
  const creating = Promise.withResolvers<number>()
  const destroying = Promise.withResolvers<void>()
  let calls = 0
  const pool = new ResourcePool({
    max: 1,
    create: () => (++calls === 1 ? creating.promise : 2),
    destroy: () => destroying.promise,
  })
  const first = pool.acquire()
  const second = pool.acquire()
  expect(calls).toBe(1)
  creating.resolve(1)
  const lease = await first
  lease.invalidate()
  const release = lease.release()
  // Allow a premature grant and the waiting borrower both to resume.
  await microtasks(5)
  expect(calls).toBe(1)
  destroying.resolve()
  await release
  await using next = await second
  expect(next.value).toBe(2)
})

it('recovers a failed creation and reuses a resource after application failure', async () => {
  const error = new Error('failed')
  let calls = 0
  const pool = new ResourcePool({
    max: 1,
    create: () => {
      if (++calls === 1) throw error
      return calls
    },
  })
  await expect(pool.acquire()).rejects.toBe(error)
  await expect(
    pool.use(() => {
      throw error
    }),
  ).rejects.toBe(error)
  expect(await pool.use((value) => value)).toBe(2)
})

it('preserves a callback result when destruction fails and withholds its slot', async () => {
  const failure = new Error('still open')
  const pool = new ResourcePool({ max: 1, create: () => 1, destroy: () => Promise.reject(failure) })
  expect(
    await pool.use((value, lease) => {
      lease.invalidate()
      return value
    }),
  ).toBe(1)
  expect(pool.destructionFailures[0]?.error).toBe(failure)
  let entered = false
  void pool.use(() => {
    entered = true
  })
  await microtasks(5)
  expect(entered).toBe(false)
})

it('reads the selected cleanup hook once and calls it on the resource', async () => {
  let reads = 0
  const resource = {
    get [Symbol.dispose]() {
      reads++
      return function (this: unknown) {
        expect(this).toBe(resource)
      }
    },
  }
  const pool = new ResourcePool({ max: 1, create: () => resource })
  await pool.use((_value, lease) => {
    lease.invalidate()
  })
  expect(reads).toBe(1)
  expect(pool.destructionFailures).toEqual([])
})
