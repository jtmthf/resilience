import { array, assert, constant, constantFrom, integer, oneof, property, record } from 'fast-check'
import { expect, it } from '@fixture/test-runner'
import { ClosedError, Permit, Semaphore } from '../src/index.js'

it('disposal after release preserves the next owner even before it resumes', async () => {
  const semaphore = new Semaphore(1)
  const first = semaphore.tryAcquire()
  if (!first) throw new Error('Expected a free permit')
  expect(first).toBeInstanceOf(Permit)
  expect(first.released).toBe(false)
  expect(first.release()).toBe(true)
  const next = semaphore.acquire()
  first[Symbol.dispose]()
  expect(first.release()).toBe(false)
  expect(first.released).toBe(true)
  expect(semaphore.tryAcquire()).toBeUndefined()
  {
    using owner = await next
    expect(owner.released).toBe(false)
  }
  expect(semaphore.available).toBe(1)
})

it('holds capacity until work settles and returns its result', async () => {
  const semaphore = new Semaphore(1)
  const work = Promise.withResolvers<object>()
  const result = semaphore.run(() => work.promise)
  expect(semaphore.tryAcquire()).toBeUndefined()
  const value = {}
  work.resolve(value)
  expect(await result).toBe(value)
  expect(await semaphore.run(() => 42)).toBe(42)
  expect(semaphore.available).toBe(1)
})

it('closes admission without revoking ownership', async () => {
  const semaphore = new Semaphore(1)
  const owner = semaphore.acquire()
  semaphore.close()
  expect(semaphore.closed).toBe(true)
  expect(semaphore.inUse).toBe(1)
  expect(() => semaphore.tryAcquire()).toThrow(ClosedError)
  await expect(semaphore.acquire()).rejects.toBeInstanceOf(ClosedError)
  await expect(semaphore.acquire()).rejects.toMatchObject({
    code: 'ERR_CLOSED',
    message: 'The semaphore is closed',
  })
  expect((await owner).release()).toBe(true)
  await expect(semaphore.run(() => 1)).rejects.toBeInstanceOf(ClosedError)
})

it('rejects invalid capacities and direct construction of permits', () => {
  expect(() => {
    Reflect.construct(Permit, [])
  }).toThrow(TypeError)
  expect(() => {
    Reflect.construct(Semaphore, ['1'])
  }).toThrow(TypeError)
  for (const capacity of [-1, 0, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    expect(() => new Semaphore(capacity)).toThrow(RangeError)
  }
})

it('returns capacity and preserves synchronous throws and rejections', async () => {
  const semaphore = new Semaphore(1)
  const reason = new Error('failed')
  await expect(
    semaphore.run(() => {
      throw reason
    }),
  ).rejects.toBe(reason)
  await expect(semaphore.run(() => Promise.reject(reason))).rejects.toBe(reason)
  expect(semaphore.available).toBe(1)
})

it('rejects unsupported waits without starting work or disturbing the owner', async () => {
  const semaphore = new Semaphore(1)
  using owner = await semaphore.acquire()
  let started = false
  await expect(semaphore.acquire()).rejects.toBeInstanceOf(Error)
  await expect(
    semaphore.run(() => {
      started = true
    }),
  ).rejects.toBeInstanceOf(Error)
  expect(started).toBe(false)
  expect(owner.released).toBe(false)
  expect(semaphore.available).toBe(0)
})

const operation = oneof(
  record({ kind: constant('acquire') }),
  record({ kind: constantFrom('release', 'dispose'), index: integer({ min: 0, max: 59 }) }),
)

it('conserves capacity across repeated releases and disposals', async () => {
  await assert(
    property(
      integer({ min: 1, max: 4 }),
      array(operation, { minLength: 10, maxLength: 60 }),
      async (capacity, actions) => {
        const semaphore = new Semaphore(capacity)
        const permits: Permit[] = []
        const owners = new Set<Permit>()
        for (const action of actions) {
          if (action.kind === 'acquire') {
            const permit = semaphore.tryAcquire()
            expect(permit === undefined).toBe(owners.size === capacity)
            if (permit) {
              permits.push(permit)
              owners.add(permit)
            }
          } else if (permits.length > 0) {
            const permit = permits[action.index % permits.length]
            if (permit) {
              const held = owners.delete(permit)
              if (action.kind === 'release') expect(permit.release()).toBe(held)
              else permit[Symbol.dispose]()
              expect(permit.released).toBe(true)
            }
          }
          expect(semaphore.inUse).toBe(owners.size)
          expect(semaphore.available + owners.size).toBe(semaphore.capacity)
        }
      },
    ),
  )
})
