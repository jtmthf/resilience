import { describe, expect, it } from '@fixture/test-runner'
import { DeadlineExceededError } from '@resiliencejs/cancellation'
import { ClosedError, ReadWriteLock, type AcquireOptions } from '../src/index.js'
import { interruption } from './interruption-source.js'
import { microtasks } from './microtasks.js'
import { modeOf } from './lock-mode.js'
import { overdueCallers } from './overdue-callers.js'

const modes = ['read', 'write'] as const

/** Nobody has the lock or is waiting for it. */
function expectFree(lock: ReadWriteLock): void {
  expect(lock.tryAcquireWrite()?.release()).toBe(true)
}

/** Work that logs its start and lasts until it is finished by name. */
function controlledWork() {
  const active = new Map<string, () => void>()
  return {
    active: () => [...active.keys()],
    start: (name: string) => () => {
      const { promise, resolve } = Promise.withResolvers<void>()
      active.set(name, resolve)
      return promise
    },
    finish: async (name: string) => {
      active.get(name)?.()
      active.delete(name)
      await microtasks(10)
    },
  }
}

it('admits two readers, a writer, two readers and a writer in turn', async () => {
  const lock = new ReadWriteLock()
  const { active, start, finish } = controlledWork()
  const all = Promise.all([
    lock.read(start('reader 1')),
    lock.read(start('reader 2')),
    lock.write(start('writer 1')),
    lock.read(start('reader 3')),
    lock.read(start('reader 4')),
    lock.write(start('writer 2')),
  ])
  expect(active()).toEqual(['reader 1', 'reader 2'])
  await finish('reader 1')
  // One reader is left. The writer still waits, and so do the readers behind it.
  expect(active()).toEqual(['reader 2'])
  await finish('reader 2')
  expect(active()).toEqual(['writer 1'])
  await finish('writer 1')
  expect(active()).toEqual(['reader 3', 'reader 4'])
  await finish('reader 4')
  expect(active()).toEqual(['reader 3'])
  await finish('reader 3')
  expect(active()).toEqual(['writer 2'])
  await finish('writer 2')
  await all
  expect(active()).toEqual([])
})

it('shares read permits, keeps a write permit exclusive and counts only the first release', async () => {
  const lock = new ReadWriteLock()
  const first = await lock.acquireRead()
  const second = lock.tryAcquireRead()
  expect(second?.released).toBe(false)
  expect(lock.tryAcquireWrite()).toBeUndefined()
  expect(first.release()).toBe(true)
  // The second reader remains, so releasing the first again must not admit a writer.
  expect(first.release()).toBe(false)
  expect(lock.tryAcquireWrite()).toBeUndefined()
  expect(second?.release()).toBe(true)
  {
    using writer = await lock.acquireWrite()
    expect(writer.released).toBe(false)
    expect(lock.tryAcquireRead()).toBeUndefined()
    expect(lock.tryAcquireWrite()).toBeUndefined()
  }
  expectFree(lock)
})

it('lets no new reader pass a waiting writer, even through immediate acquisition', async () => {
  const lock = new ReadWriteLock()
  const reader = await lock.acquireRead()
  const order: string[] = []
  const writer = lock.write(() => order.push('writer'))
  expect(lock.tryAcquireRead()).toBeUndefined()
  const late = lock.acquireRead().then((permit) => {
    order.push('late reader')
    return permit
  })
  await microtasks(10)
  expect(order).toEqual([])
  reader.release()
  // The lock is reserved for the writer before its work starts.
  expect(lock.tryAcquireRead()).toBeUndefined()
  await writer
  expect((await late).release()).toBe(true)
  expect(order).toEqual(['writer', 'late reader'])
  expectFree(lock)
})

it('takes no weight from its options, so reads stay shared and writes exclusive', async () => {
  const lock = new ReadWriteLock()
  const heavy: AcquireOptions = { weight: Number.MAX_SAFE_INTEGER }
  const light: AcquireOptions = { weight: 1 }
  const readers = [await lock.acquireRead(heavy), await lock.acquireRead(heavy)]
  for (const reader of readers) reader.release()
  const writer = await lock.acquireWrite(light)
  expect(lock.tryAcquireRead()).toBeUndefined()
  writer.release()
  expectFree(lock)
})

it('closes admission in both modes without revoking ownership', async () => {
  for (const owned of modes) {
    const lock = new ReadWriteLock()
    const owner = await modeOf(lock, owned).acquire()
    let started = false
    const start = () => {
      started = true
    }
    const waits: Promise<unknown>[] = [
      lock.acquireWrite(),
      lock.acquireRead(),
      lock.write(start),
      lock.read(start),
    ]
    expect(lock.closed).toBe(false)
    lock.close()
    lock.close()
    expect(lock.closed).toBe(true)
    waits.push(lock.acquireRead(), lock.acquireWrite())
    for (const wait of waits) await expect(wait).rejects.toBeInstanceOf(ClosedError)
    expect(() => lock.tryAcquireRead()).toThrow(ClosedError)
    expect(() => lock.tryAcquireWrite()).toThrow(ClosedError)
    expect(started).toBe(false)
    expect(owner.release()).toBe(true)
  }
})

it.each(modes)('returns a lock already reserved for a %s when it closes', async (mode) => {
  const lock = new ReadWriteLock()
  const owner = await lock.acquireWrite()
  const { run, acquire } = modeOf(lock, mode)
  let started = false
  const waits: Promise<unknown>[] = [
    run(() => {
      started = true
    }),
    acquire(),
  ]
  owner.release()
  lock.close()
  for (const wait of waits) await expect(wait).rejects.toBeInstanceOf(ClosedError)
  expect(started).toBe(false)
})

it('interrupts overdue callers without nesting when their listeners close it too', async () => {
  const lock = new ReadWriteLock()
  const owner = await lock.acquireWrite()
  const callers = overdueCallers(
    300,
    (options) => lock.acquireRead(options),
    () => lock.close(),
  )
  callers.expire()
  lock.close()
  // A close that nested once per caller would overflow the stack in a longer queue.
  expect(callers.depth()).toBe(1)
  await microtasks(10)
  expect(callers.outcomes().every((reason) => DeadlineExceededError.is(reason))).toBe(true)
  expect(owner.release()).toBe(true)
})

for (const mode of modes) {
  it(`preserves the error of a failed ${mode} and admits both modes afterwards`, async () => {
    const lock = new ReadWriteLock()
    const { run } = modeOf(lock, mode)
    const reason = new Error('failed')
    const failures: (() => unknown)[] = [
      () => {
        throw reason
      },
      () => Promise.reject(reason),
    ]
    for (const fail of failures) {
      const failed = run(fail)
      const next = Promise.all([lock.write(() => 'write'), lock.read(() => 'read')])
      await expect(failed).rejects.toBe(reason)
      expect(await next).toEqual(['write', 'read'])
    }
    expectFree(lock)
  })
}

for (const kind of ['signal', 'scope'] as const) {
  describe(`a lock wait interrupted by a ${kind}`, () => {
    it.each(modes)('never starts a %s interrupted beforehand, even if it could', async (mode) => {
      const lock = new ReadWriteLock()
      const { run, acquire } = modeOf(lock, mode)
      const { options, interrupt } = interruption(kind)
      interrupt('stopped')
      let started = false
      const work = () => {
        started = true
      }
      await expect(run(work, options)).rejects.toBe('stopped')
      await expect(acquire(options)).rejects.toBe('stopped')
      expect(started).toBe(false)
      expectFree(lock)
    })

    it.each(modes)('returns a lock already reserved for a %s to those behind it', async (mode) => {
      const lock = new ReadWriteLock()
      const owner = await lock.acquireWrite()
      const { options, interrupt } = interruption(kind)
      const order: string[] = []
      const enter = (name: string) => () => order.push(name)
      const { run, acquire } = modeOf(lock, mode)
      const ran = run(enter('interrupted'), options)
      const acquired = acquire(options)
      const rest = [lock.write(enter('writer')), lock.read(enter('reader'))]
      owner.release()
      interrupt('stopped')
      await expect(ran).rejects.toBe('stopped')
      await expect(acquired).rejects.toBe('stopped')
      await Promise.all(rest)
      expect(order).toEqual(['writer', 'reader'])
      expectFree(lock)
    })

    it.each(modes)('keeps a %s permit once its promise fulfills', async (mode) => {
      const lock = new ReadWriteLock()
      const owner = await lock.acquireWrite()
      const { options, interrupt } = interruption(kind)
      let resumed = false
      const acquired = modeOf(lock, mode)
        .acquire(options)
        .then((permit) => {
          resumed = true
          return permit
        })
      owner.release()
      // Runs after the promise is fulfilled and before the caller resumes.
      await Promise.resolve().then(() => {
        expect(resumed).toBe(false)
        interrupt('late')
      })
      const permit = await acquired
      expect(lock.tryAcquireWrite()).toBeUndefined()
      expect(permit.release()).toBe(true)
      expectFree(lock)
    })

    it('lets waiting readers join the current one when the writer ahead of them leaves', async () => {
      const lock = new ReadWriteLock()
      const reader = await lock.acquireRead()
      const { options, interrupt } = interruption(kind)
      const writer = lock.acquireWrite(options)
      const readers = [lock.acquireRead(), lock.acquireRead()]
      interrupt('stopped')
      await expect(writer).rejects.toBe('stopped')
      const joined = await Promise.all(readers)
      expect(reader.released).toBe(false)
      for (const permit of [reader, ...joined]) permit.release()
      expectFree(lock)
    })

    it.each(modes)('admits no writer until a %s that ignores it finishes', async (mode) => {
      const lock = new ReadWriteLock()
      const { options, interrupt } = interruption(kind)
      const work = Promise.withResolvers<string>()
      const ignoring = modeOf(lock, mode).run(() => work.promise, options)
      let started = false
      const next = lock.write(() => {
        started = true
      })
      interrupt('ignored')
      await microtasks(10)
      expect(started).toBe(false)
      work.resolve('done')
      expect(await ignoring).toBe('done')
      await next
      expect(started).toBe(true)
    })

    it.each([
      { held: 'read', wanted: 'write' },
      { held: 'write', wanted: 'read' },
      { held: 'write', wanted: 'write' },
    ] as const)(
      'ends an unsupported wait to $wanted while holding a $held permit',
      async ({ held, wanted }) => {
        const lock = new ReadWriteLock()
        const { options, interrupt } = interruption(kind)
        const owner = await modeOf(lock, held).acquire()
        let ended = false
        const inner = modeOf(lock, wanted)
          .acquire(options)
          .finally(() => {
            ended = true
          })
        await microtasks(10)
        expect(ended).toBe(false)
        interrupt('gave up')
        await expect(inner).rejects.toBe('gave up')
        expect(owner.release()).toBe(true)
        expectFree(lock)
      },
    )

    it('ends an unsupported wait to read again behind a writer', async () => {
      const lock = new ReadWriteLock()
      const { options, interrupt } = interruption(kind)
      const outer = await lock.acquireRead()
      const writer = lock.write(() => 'written')
      let ended = false
      const inner = lock.acquireRead(options).finally(() => {
        ended = true
      })
      await microtasks(10)
      expect(ended).toBe(false)
      interrupt('gave up')
      await expect(inner).rejects.toBe('gave up')
      expect(outer.release()).toBe(true)
      expect(await writer).toBe('written')
      expectFree(lock)
    })
  })
}

it('lets a queued writer change the state between releasing a read and acquiring a write', async () => {
  const lock = new ReadWriteLock()
  let version = 1
  const reader = await lock.acquireRead()
  const seen = version
  const rival = lock.write(() => {
    version = 2
  })
  reader.release()
  using _writer = await lock.acquireWrite()
  await rival
  // What the read saw is out of date, so the new writer has to look again.
  expect(seen).toBe(1)
  expect(version).toBe(2)
})
