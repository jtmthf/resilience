import { describe, expect, it } from '@fixture/test-runner'
import { DeadlineExceededError } from '@resiliencejs/cancellation'
import { ClosedError, KeyedSemaphore, type Permit } from '../src/index.js'
import { interruption } from './interruption-source.js'
import { microtasks } from './microtasks.js'
import { outcomeOf } from './outcome-of.js'
import { overdueCallers } from './overdue-callers.js'

/** Takes capacity that must be free. */
function take(
  semaphore: KeyedSemaphore<string>,
  { key, weight = 1 }: { readonly key: string; readonly weight?: number },
): Permit {
  const permit = semaphore.tryAcquire(key, { weight })
  if (!permit) throw new Error(`Expected ${weight} free units of ${key}`)
  return permit
}

it('saturates one key without holding up another, which has the same capacity', async () => {
  const semaphore = new KeyedSemaphore<string>(2)
  const gate = Promise.withResolvers<void>()
  const started: string[] = []
  const enter = (name: string) => async () => {
    started.push(name)
    if (name.startsWith('a')) await gate.promise
    return name
  }
  const slow = ['a1', 'a2', 'a3'].map((name) => semaphore.run('a', enter(name)))
  const others = ['b1', 'b2'].map((name) => semaphore.run('b', enter(name)))
  expect(started).toEqual(['a1', 'a2', 'b1', 'b2'])
  expect(await Promise.all(others)).toEqual(['b1', 'b2'])
  expect(await semaphore.run('b', enter('b3'))).toBe('b3')
  expect(started).not.toContain('a3')
  gate.resolve()
  expect(await Promise.all(slow)).toEqual(['a1', 'a2', 'a3'])
  expect(semaphore.size).toBe(0)
})

it('takes and returns a whole weight on one key and admits its callers in arrival order', async () => {
  const semaphore = new KeyedSemaphore<string>(3)
  const permit = take(semaphore, { key: 'a', weight: 2 })
  expect(semaphore.tryAcquire('a', { weight: 2 })).toBeUndefined()
  const started: string[] = []
  const heavy = semaphore.run('a', () => started.push('heavy'), { weight: 3 })
  const light = semaphore.run('a', () => started.push('light'))
  // One unit is free but nobody passes the heavy caller. Another key has its own queue.
  expect(semaphore.tryAcquire('a')).toBeUndefined()
  expect(take(semaphore, { key: 'b', weight: 3 }).release()).toBe(true)
  expect(started).toEqual([])
  permit.release()
  await Promise.all([heavy, light])
  expect(started).toEqual(['heavy', 'light'])
  expect(semaphore.size).toBe(0)
})

it('rejects a capacity that no key could use, before any key does', () => {
  for (const capacity of [-1, 0, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    expect(() => new KeyedSemaphore(capacity)).toThrow(RangeError)
  }
  expect(() => new KeyedSemaphore('1' as unknown as number)).toThrow(TypeError)
  expect(new KeyedSemaphore(3).capacity).toBe(3)
})

it('rejects weights that could never fit without keeping the key', async () => {
  const semaphore = new KeyedSemaphore<string>(2)
  let started = false
  const work = () => {
    started = true
  }
  const signal = AbortSignal.abort('stopped')
  const checkAll = async (size: number) => {
    for (const weight of [-1, 0, 1.5, NaN, 3]) {
      expect(() => semaphore.tryAcquire('a', { weight })).toThrow(RangeError)
      expect(semaphore.size).toBe(size)
      await expect(semaphore.acquire('a', { weight, signal })).rejects.toBeInstanceOf(RangeError)
      expect(semaphore.size).toBe(size)
      await expect(semaphore.run('a', work, { weight, signal })).rejects.toBeInstanceOf(RangeError)
      expect(semaphore.size).toBe(size)
    }
  }
  await checkAll(0)
  // A refused caller leaves the key to its owner.
  const owner = take(semaphore, { key: 'a' })
  await checkAll(1)
  expect(semaphore.tryAcquire('a', { weight: 2 })).toBeUndefined()
  semaphore.close()
  await checkAll(1)
  expect(owner.release()).toBe(true)
  await checkAll(0)
  expect(started).toBe(false)
})

it('keeps a key until the last of its owners, reservations and waiters is gone', async () => {
  const semaphore = new KeyedSemaphore<string>(2)
  const owners = [take(semaphore, { key: 'a' }), take(semaphore, { key: 'a' })]
  owners[0]?.release()
  // Forgetting the key now would give the next callers a fresh capacity beside the other owner.
  expect(semaphore.size).toBe(1)
  expect(semaphore.tryAcquire('a', { weight: 2 })).toBeUndefined()
  const heavy = semaphore.acquire('a', { weight: 2 })
  owners[1]?.release()
  // Only a reservation is left.
  expect(semaphore.size).toBe(1)
  expect(semaphore.tryAcquire('a')).toBeUndefined()
  {
    using permit = await heavy
    expect(permit.released).toBe(false)
    expect(semaphore.tryAcquire('a')).toBeUndefined()
  }
  expect(semaphore.size).toBe(0)
})

it('keeps late releases by the owners of a forgotten key away from its replacement', async () => {
  const semaphore = new KeyedSemaphore<string>(3)
  for (let round = 0; round < 100; round++) {
    const previous = [take(semaphore, { key: 'a' }), take(semaphore, { key: 'a', weight: 2 })]
    for (const permit of previous) expect(permit.release()).toBe(true)
    expect(semaphore.size).toBe(0)
    const replacement = take(semaphore, { key: 'a', weight: 2 })
    const waiting = semaphore.acquire('a', { weight: 3 })
    for (const permit of previous) expect(permit.release()).toBe(false)
    previous[1]?.[Symbol.dispose]()
    expect(semaphore.size).toBe(1)
    expect(semaphore.tryAcquire('a')).toBeUndefined()
    replacement.release()
    ;(await waiting).release()
    expect(semaphore.size).toBe(0)
  }
})

it('returns the whole weight of failed work with its original error', async () => {
  const semaphore = new KeyedSemaphore<string>(3)
  const reason = new Error('failed')
  const failures: (() => unknown)[] = [
    () => {
      throw reason
    },
    () => Promise.reject(reason),
  ]
  for (const fail of failures) {
    const failed = semaphore.run('a', fail, { weight: 2 })
    const next = semaphore.run('a', () => 'next', { weight: 3 })
    await expect(failed).rejects.toBe(reason)
    expect(await next).toBe('next')
    expect(semaphore.size).toBe(0)
  }
})

for (const kind of ['signal', 'scope'] as const) {
  describe(`a weighted wait for a key interrupted by a ${kind}`, () => {
    it('admits the lighter callers of its own key that it held back', async () => {
      const semaphore = new KeyedSemaphore<string>(3)
      const owners = ['a', 'b'].map((key) => take(semaphore, { key }))
      const { options, interrupt } = interruption(kind)
      const heavy = outcomeOf(semaphore.acquire('a', { ...options, weight: 3 }))
      const other = semaphore.acquire('b', { weight: 3 })
      const lights = [semaphore.acquire('a'), semaphore.acquire('a')]
      interrupt('stopped')
      expect(semaphore.tryAcquire('a')).toBeUndefined()
      expect(await heavy).toBe('stopped')
      for (const permit of await Promise.all(lights)) permit.release()
      // The other key still has its owner and its waiter.
      expect(semaphore.size).toBe(2)
      for (const owner of owners) owner.release()
      ;(await other).release()
      expect(semaphore.size).toBe(0)
    })

    it('returns the whole weight of a reservation, or forgets the key if nobody else uses it', async () => {
      const semaphore = new KeyedSemaphore<string>(3)
      for (const shared of [true, false]) {
        const remaining = shared ? take(semaphore, { key: 'a' }) : undefined
        const owner = take(semaphore, { key: 'a', weight: 2 })
        const { options, interrupt } = interruption(kind)
        const reserved = outcomeOf(semaphore.acquire('a', { ...options, weight: 2 }))
        owner.release()
        interrupt('stopped')
        expect(semaphore.size).toBe(shared ? 1 : 0)
        expect(take(semaphore, { key: 'a', weight: shared ? 2 : 3 }).release()).toBe(true)
        expect(await reserved).toBe('stopped')
        remaining?.release()
        expect(semaphore.size).toBe(0)
      }
    })

    it('never starts work interrupted beforehand and leaves work that has started alone', async () => {
      const semaphore = new KeyedSemaphore<string>(2)
      const { options, interrupt } = interruption(kind)
      const work = Promise.withResolvers<string>()
      const ignoring = semaphore.run('a', () => work.promise, { ...options, weight: 2 })
      interrupt('stopped')
      let started = false
      const late = semaphore.run('b', () => (started = true), options)
      expect(semaphore.size).toBe(1)
      expect(await outcomeOf(late)).toBe('stopped')
      expect(started).toBe(false)
      expect(semaphore.tryAcquire('a')).toBeUndefined()
      work.resolve('done')
      expect(await ignoring).toBe('done')
      expect(semaphore.size).toBe(0)
    })
  })
}

it('closes every key at once, returning reservations and keeping owners', async () => {
  const semaphore = new KeyedSemaphore<string>(3)
  const owner = take(semaphore, { key: 'a' })
  const releasing = [
    take(semaphore, { key: 'a', weight: 2 }),
    take(semaphore, { key: 'b', weight: 3 }),
  ]
  let started = false
  const work = () => {
    started = true
  }
  const waits = [
    semaphore.acquire('a', { weight: 2 }),
    semaphore.run('a', work, { weight: 3 }),
    semaphore.run('b', work, { weight: 2 }),
    semaphore.acquire('b', { weight: 2 }),
  ]
  // Both keys now have a reservation and a waiter, and one still has an owner.
  for (const permit of releasing) permit.release()
  semaphore.close()
  semaphore.close()
  expect(semaphore.closed).toBe(true)
  expect(semaphore.size).toBe(1)
  for (const key of ['a', 'b', 'new']) {
    waits.push(semaphore.acquire(key), semaphore.run(key, work))
    expect(() => semaphore.tryAcquire(key)).toThrow(ClosedError)
  }
  expect(semaphore.size).toBe(1)
  expect(await Promise.all(waits.map(outcomeOf))).toEqual(waits.map(() => 'closed'))
  expect(started).toBe(false)
  expect(owner.release()).toBe(true)
  expect(semaphore.size).toBe(0)
})

it('interrupts overdue callers without nesting when their listeners close it too', async () => {
  const semaphore = new KeyedSemaphore<string>(1)
  const owner = take(semaphore, { key: 'a' })
  const callers = overdueCallers(
    300,
    (options) => semaphore.acquire('a', options),
    () => semaphore.close(),
  )
  callers.expire()
  semaphore.close()
  // A close that nested once per caller would overflow the stack in a longer queue.
  expect(callers.depth()).toBe(1)
  await microtasks(10)
  expect(callers.outcomes().every((reason) => DeadlineExceededError.is(reason))).toBe(true)
  expect(owner.release()).toBe(true)
  expect(semaphore.size).toBe(0)
})
