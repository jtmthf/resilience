import { array, assert, constantFrom, nat, property, record } from 'fast-check'
import { describe, expect, it } from '@fixture/test-runner'
import { DeadlineExceededError } from '@resiliencejs/cancellation'
import { ClosedError, Mutex } from '../src/index.js'
import { interruption } from './interruption-source.js'
import { microtasks } from './microtasks.js'
import { overdueCallers } from './overdue-callers.js'

it('loses no update when callers read, wait and write back', async () => {
  let balance = 100
  const add = (amount: number) => async () => {
    const read = balance
    await Promise.resolve()
    balance = read + amount
    return balance
  }
  const mutex = new Mutex()
  const balances = await Promise.all([10, -30, 5].map((amount) => mutex.runExclusive(add(amount))))
  // Each result builds on the update before it, in arrival order.
  expect(balances).toEqual([110, 80, 85])
  expect(balance).toBe(85)
})

it('holds one permit until its owner releases it, explicitly or at the end of a block', async () => {
  const mutex = new Mutex()
  const first = await mutex.acquire()
  expect(mutex.tryAcquire()).toBeUndefined()
  const second = mutex.acquire()
  expect(first.release()).toBe(true)
  // The lock is reserved for the second caller, so releasing again cannot free it.
  expect(first.release()).toBe(false)
  expect(mutex.tryAcquire()).toBeUndefined()
  {
    using permit = await second
    expect(permit.released).toBe(false)
    expect(mutex.tryAcquire()).toBeUndefined()
  }
  const third = mutex.tryAcquire()
  expect(third?.release()).toBe(true)
})

it('preserves the error of failed work and stays usable', async () => {
  const mutex = new Mutex()
  const reason = new Error('failed')
  const failures: (() => unknown)[] = [
    () => {
      throw reason
    },
    () => Promise.reject(reason),
  ]
  for (const fail of failures) {
    const failed = mutex.runExclusive(fail)
    const next = mutex.runExclusive(() => 'next')
    await expect(failed).rejects.toBe(reason)
    expect(await next).toBe('next')
  }
  expect(mutex.tryAcquire()?.release()).toBe(true)
})

it('closes admission without revoking ownership', async () => {
  const mutex = new Mutex()
  const owner = await mutex.acquire()
  let started = false
  const waits = [
    mutex.acquire(),
    mutex.runExclusive(() => {
      started = true
    }),
  ]
  expect(mutex.closed).toBe(false)
  mutex.close()
  mutex.close()
  expect(mutex.closed).toBe(true)
  waits.push(mutex.acquire())
  for (const wait of waits) await expect(wait).rejects.toBeInstanceOf(ClosedError)
  // Nothing says that a semaphore is behind the mutex.
  await expect(mutex.acquire()).rejects.toMatchObject({
    message: 'The synchronization primitive was closed',
  })
  expect(() => mutex.tryAcquire()).toThrow(ClosedError)
  expect(started).toBe(false)
  expect(owner.released).toBe(false)
  expect(owner.release()).toBe(true)
})

it('interrupts overdue callers without nesting when their listeners close it too', async () => {
  const mutex = new Mutex()
  const owner = await mutex.acquire()
  const callers = overdueCallers(
    300,
    (options) => mutex.acquire(options),
    () => mutex.close(),
  )
  callers.expire()
  mutex.close()
  // A close that nested once per caller would overflow the stack in a longer queue.
  expect(callers.depth()).toBe(1)
  await microtasks(10)
  expect(callers.outcomes().every((reason) => DeadlineExceededError.is(reason))).toBe(true)
  expect(owner.release()).toBe(true)
})

for (const kind of ['signal', 'scope'] as const) {
  describe(`a mutex wait interrupted by a ${kind}`, () => {
    it('never starts when interrupted beforehand, even if the mutex is free', async () => {
      const mutex = new Mutex()
      const { options, interrupt } = interruption(kind)
      interrupt('stopped')
      let started = false
      const work = () => {
        started = true
      }
      await expect(mutex.runExclusive(work, options)).rejects.toBe('stopped')
      await expect(mutex.acquire(options)).rejects.toBe('stopped')
      expect(started).toBe(false)
      expect(mutex.tryAcquire()?.release()).toBe(true)
    })

    it('leaves the queue and passes on a lock already reserved for it', async () => {
      const mutex = new Mutex()
      const owner = await mutex.acquire()
      const [reserved, waiting] = [interruption(kind), interruption(kind)]
      const order: string[] = []
      const enter = (name: string) => () => order.push(name)
      const first = mutex.runExclusive(enter('reserved'), reserved.options)
      const second = mutex.runExclusive(enter('waiting'), waiting.options)
      const last = mutex.runExclusive(enter('last'))
      waiting.interrupt('left the queue')
      owner.release()
      reserved.interrupt('returned the lock')
      expect(mutex.tryAcquire()).toBeUndefined()
      await expect(first).rejects.toBe('returned the lock')
      await expect(second).rejects.toBe('left the queue')
      await last
      expect(order).toEqual(['last'])
      expect(mutex.tryAcquire()?.release()).toBe(true)
    })

    it('admits nobody until work that ignores the interruption finishes', async () => {
      const mutex = new Mutex()
      const { options, interrupt } = interruption(kind)
      const work = Promise.withResolvers<string>()
      const ignoring = mutex.runExclusive(() => work.promise, options)
      let started = false
      const next = mutex.runExclusive(() => {
        started = true
      })
      interrupt('ignored')
      await microtasks(10)
      expect(started).toBe(false)
      expect(mutex.tryAcquire()).toBeUndefined()
      work.resolve('done')
      expect(await ignoring).toBe('done')
      await next
      expect(started).toBe(true)
    })

    it('ends an unsupported wait to acquire a mutex that the caller holds', async () => {
      const mutex = new Mutex()
      const { options, interrupt } = interruption(kind)
      let ended = false
      const outer = mutex.runExclusive(() =>
        mutex
          .runExclusive(() => {}, options)
          .finally(() => {
            ended = true
          }),
      )
      await microtasks(10)
      expect(ended).toBe(false)
      interrupt('gave up')
      await expect(outer).rejects.toBe('gave up')
      expect(mutex.tryAcquire()?.release()).toBe(true)
    })
  })
}

it('applies every update that starts exactly once, in arrival order, despite failures and interruptions', async () => {
  const caller = record({
    arrival: nat(4),
    work: nat(6),
    interruptedAfter: nat(24),
    kind: constantFrom('signal', 'scope'),
    ending: constantFrom('write', 'write', 'fail'),
  })
  await assert(
    property(array(caller, { minLength: 2, maxLength: 20 }), async (callers) => {
      const mutex = new Mutex()
      const failure = new Error('failed')
      const started: number[] = []
      let written: readonly number[] = []
      const expected: number[] = []
      const waits: Promise<unknown>[] = []
      for (const [index, step] of callers.entries()) {
        const { arrival, work, interruptedAfter, kind, ending } = step
        await microtasks(arrival)
        const { options, interrupt } = interruption(kind)
        const update = async () => {
          started.push(index)
          const read = written
          await microtasks(work)
          if (ending === 'fail') throw failure
          written = [...read, index]
        }
        waits.push(
          mutex.runExclusive(update, options).then(
            () => expected.push(index),
            (reason: unknown) => {
              expect(reason).toBe(started.includes(index) ? failure : 'interrupted')
            },
          ),
          microtasks(interruptedAfter).then(() => interrupt('interrupted')),
        )
      }
      await Promise.all(waits)
      expect(written).toEqual(expected)
      expect(started).toEqual(started.toSorted((left, right) => left - right))
      expect(mutex.tryAcquire()?.release()).toBe(true)
    }),
  )
})
