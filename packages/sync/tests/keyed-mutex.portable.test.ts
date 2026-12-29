import { describe, expect, it } from '@fixture/test-runner'
import { createCancellationScope, DeadlineExceededError } from '@resiliencejs/cancellation'
import { Deadline } from '@resiliencejs/time'
import { ClosedError, KeyedMutex, type Permit, type WaitOptions } from '../src/index.js'
import { interruption } from './interruption-source.js'
import { lateClock, second } from './late-clock.js'
import { microtasks } from './microtasks.js'
import { outcomeOf } from './outcome-of.js'
import { overdueCallers } from './overdue-callers.js'

/** Takes a key that must be free. */
function take<K>(mutex: KeyedMutex<K>, key: K): Permit {
  const permit = mutex.tryAcquire(key)
  if (!permit) throw new Error('Expected a free key')
  return permit
}

/** Options whose deadline has passed without anyone noticing, so that using them runs `listener`. */
function overdue(listener: () => void): WaitOptions {
  const { time, advance } = lateClock()
  const scope = createCancellationScope({ deadline: Deadline.after(second, time), time })
  scope.signal.addEventListener('abort', listener)
  advance()
  return { scope }
}

it('takes turns on one key in arrival order while other keys proceed', async () => {
  const mutex = new KeyedMutex<string>()
  const gate = Promise.withResolvers<void>()
  const started: string[] = []
  const enter = (name: string) => async () => {
    started.push(name)
    if (name === 'a1') await gate.promise
    return name
  }
  const slow = ['a1', 'a2', 'a3'].map((name) => mutex.runExclusive('a', enter(name)))
  // Nobody holds the other key, so its work starts at once and finishes while the first is stuck.
  const other = mutex.runExclusive('b', enter('b1'))
  expect(started).toEqual(['a1', 'b1'])
  expect(await other).toBe('b1')
  expect(await mutex.runExclusive('b', enter('b2'))).toBe('b2')
  expect(started).toEqual(['a1', 'b1', 'b2'])
  gate.resolve()
  expect(await Promise.all(slow)).toEqual(['a1', 'a2', 'a3'])
  expect(started).toEqual(['a1', 'b1', 'b2', 'a2', 'a3'])
})

it('compares keys as a Map does', () => {
  const mutex = new KeyedMutex<unknown>()
  const [first, other] = [{ id: 1 }, { id: 1 }]
  // Each is a separate key, including two objects with the same contents.
  const permits = [first, other, 1, '1', NaN, 0, undefined, null].map((key) => take(mutex, key))
  expect(mutex.size).toBe(8)
  for (const same of [first, other, 1, '1', Number.NaN, -0, undefined, null]) {
    expect(mutex.tryAcquire(same)).toBeUndefined()
  }
  for (const permit of permits) permit.release()
  expect(mutex.size).toBe(0)
})

it('holds a permit for one key until its owner releases it, explicitly or at the end of a block', async () => {
  const mutex = new KeyedMutex<string>()
  const first = await mutex.acquire('a')
  const waiting = mutex.acquire('a')
  expect(first.release()).toBe(true)
  // The key is reserved for the second caller, so releasing again cannot free it.
  expect(first.release()).toBe(false)
  expect(mutex.tryAcquire('a')).toBeUndefined()
  {
    using permit = await waiting
    expect(permit.released).toBe(false)
    expect(mutex.tryAcquire('a')).toBeUndefined()
  }
  expect(mutex.size).toBe(0)
})

it('keeps a key through ownership, reservation and waiting, and forgets it in the turn it is freed', async () => {
  const mutex = new KeyedMutex<string>()
  const owner = take(mutex, 'a')
  const { options, interrupt } = interruption('signal')
  const interrupted = mutex.acquire('a', options)
  const next = mutex.acquire('a')
  interrupt('stopped')
  // An interrupted waiter leaves the key to its owner.
  expect(mutex.tryAcquire('a')).toBeUndefined()
  owner.release()
  // Only the reservation keeps the key now.
  expect(mutex.size).toBe(1)
  expect(mutex.tryAcquire('a')).toBeUndefined()
  const permit = await next
  expect(mutex.size).toBe(1)
  permit.release()
  expect(mutex.size).toBe(0)
  expect(await outcomeOf(interrupted)).toBe('stopped')
})

it('protects a key that is recreated in the turn it is freed from its previous owner', async () => {
  const mutex = new KeyedMutex<string>()
  let previous = take(mutex, 'a')
  for (let round = 0; round < 100; round++) {
    previous.release()
    const replacement = take(mutex, 'a')
    // Neither release concerns the replacement.
    expect(previous.release()).toBe(false)
    if (round % 2 === 0) previous[Symbol.dispose]()
    expect(mutex.size).toBe(1)
    expect(mutex.tryAcquire('a')).toBeUndefined()
    previous = replacement
  }
  previous.release()
  expect(mutex.size).toBe(0)
})

it('preserves the error of failed work and forgets the key', async () => {
  const mutex = new KeyedMutex<string>()
  const reason = new Error('failed')
  const failures: (() => unknown)[] = [
    () => {
      throw reason
    },
    () => Promise.reject(reason),
  ]
  for (const fail of failures) {
    const failed = mutex.runExclusive('a', fail)
    const next = mutex.runExclusive('a', () => 'next')
    await expect(failed).rejects.toBe(reason)
    expect(await next).toBe('next')
    expect(mutex.size).toBe(0)
    await expect(mutex.runExclusive('a', fail)).rejects.toBe(reason)
    expect(mutex.size).toBe(0)
  }
})

for (const kind of ['signal', 'scope'] as const) {
  describe(`a keyed wait interrupted by a ${kind}`, () => {
    it('never starts or keeps a key when interrupted beforehand', async () => {
      const mutex = new KeyedMutex<string>()
      const { options, interrupt } = interruption(kind)
      interrupt('stopped')
      let started = false
      const work = () => {
        started = true
      }
      expect(await outcomeOf(mutex.acquire('a', options))).toBe('stopped')
      expect(await outcomeOf(mutex.runExclusive('a', work, options))).toBe('stopped')
      expect(mutex.size).toBe(0)
      // The interruption came first, even for a mutex that has closed.
      mutex.close()
      expect(await outcomeOf(mutex.acquire('a', options))).toBe('stopped')
      expect(started).toBe(false)
      expect(mutex.size).toBe(0)
    })

    it('passes on a reserved key, or forgets it if nobody else waits', async () => {
      const mutex = new KeyedMutex<string>()
      const [first, other] = [interruption(kind), interruption(kind)]
      const owner = take(mutex, 'a')
      const waits = [mutex.acquire('a', first.options), mutex.acquire('a', other.options)]
      owner.release()
      first.interrupt('first')
      expect(mutex.tryAcquire('a')).toBeUndefined()
      other.interrupt('second')
      expect(mutex.size).toBe(0)
      expect(take(mutex, 'a').release()).toBe(true)
      expect(await Promise.all(waits.map(outcomeOf))).toEqual(['first', 'second'])
    })

    it('leaves ownership and work that has started alone', async () => {
      const mutex = new KeyedMutex<string>()
      const { options, interrupt } = interruption(kind)
      const work = Promise.withResolvers<string>()
      const acquired = mutex.acquire('a', options)
      const ignoring = mutex.runExclusive('b', () => work.promise, options)
      interrupt('ignored')
      await microtasks(10)
      expect(mutex.tryAcquire('a')).toBeUndefined()
      expect(mutex.tryAcquire('b')).toBeUndefined()
      work.resolve('done')
      expect(await ignoring).toBe('done')
      expect((await acquired).release()).toBe(true)
      expect(mutex.size).toBe(0)
    })
  })
}

it('leaves alone the replacement that a listener made while the wait was starting', async () => {
  const mutex = new KeyedMutex<string>()
  let replacement: Permit | undefined
  // Starting the wait notices the deadline, whose listener uses the key, frees it and takes it again.
  const options = overdue(() => {
    take(mutex, 'a').release()
    replacement = take(mutex, 'a')
  })
  expect(await outcomeOf(mutex.acquire('a', options))).toBeInstanceOf(DeadlineExceededError)
  expect(mutex.size).toBe(1)
  expect(mutex.tryAcquire('a')).toBeUndefined()
  expect(replacement?.release()).toBe(true)
  expect(mutex.size).toBe(0)
})

it('rejects invalid interruption sources without keeping the key', async () => {
  const mutex = new KeyedMutex<string>()
  const options = { signal: {} as AbortSignal }
  expect(await outcomeOf(mutex.acquire('a', options))).toBeInstanceOf(TypeError)
  expect(mutex.size).toBe(0)
})

describe('closing a keyed mutex', () => {
  it('rejects every wait, returns reservations and keeps owners', async () => {
    const mutex = new KeyedMutex<string>()
    const owners = ['a', 'b'].map((key) => take(mutex, key))
    const releasing = take(mutex, 'c')
    let started = false
    const work = () => {
      started = true
    }
    const waits = [
      mutex.acquire('a'),
      mutex.runExclusive('b', work),
      mutex.acquire('c'),
      mutex.runExclusive('c', work),
    ]
    releasing.release()
    expect(mutex.closed).toBe(false)
    mutex.close()
    mutex.close()
    expect(mutex.closed).toBe(true)
    // Only the keys that still have owners remain.
    expect(mutex.size).toBe(2)
    for (const key of ['a', 'c', 'new']) {
      waits.push(mutex.acquire(key), mutex.runExclusive(key, work))
      expect(() => mutex.tryAcquire(key)).toThrow(ClosedError)
    }
    expect(mutex.size).toBe(2)
    expect(await Promise.all(waits.map(outcomeOf))).toEqual(waits.map(() => 'closed'))
    expect(started).toBe(false)
    expect(owners.map((owner) => owner.release())).toEqual([true, true])
    expect(mutex.size).toBe(0)
    expect(() => mutex.tryAcquire('a')).toThrow(ClosedError)
  })

  it('interrupts overdue callers without nesting when their listeners close it too', async () => {
    const mutex = new KeyedMutex<string>()
    const owner = take(mutex, 'a')
    const callers = overdueCallers(
      300,
      (options) => mutex.acquire('a', options),
      () => mutex.close(),
    )
    callers.expire()
    mutex.close()
    // A close that nested once per caller would overflow the stack in a longer queue.
    expect(callers.depth()).toBe(1)
    await microtasks(10)
    expect(callers.outcomes().every((reason) => DeadlineExceededError.is(reason))).toBe(true)
    expect(owner.release()).toBe(true)
    expect(mutex.size).toBe(0)
  })

  it.each(['overdue first', 'overdue last'])(
    'applies what an overdue deadline interrupts on other keys first (%s)',
    async (order) => {
      const mutex = new KeyedMutex<string>()
      const owners = ['a', 'b'].map((key) => take(mutex, key))
      const [late, early] = order === 'overdue first' ? ['a', 'b'] : ['b', 'a']
      const { time, advance } = lateClock()
      const scope = createCancellationScope({ deadline: Deadline.after(second, time), time })
      const controller = new AbortController()
      const added: Promise<Permit>[] = []
      scope.signal.addEventListener('abort', () => {
        controller.abort('stopped too')
        // The mutex is closing, so this waits and then closes with the others.
        expect(mutex.closed).toBe(true)
        added.push(mutex.acquire(early))
      })
      const waits = [
        mutex.acquire(late, { scope }),
        mutex.acquire(early, { signal: controller.signal }),
      ]
      advance()
      mutex.close()
      const [expired, stopped] = await Promise.all(waits.map(outcomeOf))
      expect(expired).toBeInstanceOf(DeadlineExceededError)
      expect(stopped).toBe('stopped too')
      expect(await Promise.all(added.map(outcomeOf))).toEqual(['closed'])
      for (const owner of owners) owner.release()
      expect(mutex.size).toBe(0)
    },
  )
})
