import { describe, expect, it } from '@fixture/test-runner'
import { createCancellationScope, DeadlineExceededError } from '@resiliencejs/cancellation'
import { Deadline, type TimeSource } from '@resiliencejs/time'
import { ClosedError, ResourcePool, type WaitOptions } from '../src/index.js'
import { interruption } from './interruption-source.js'
import { lateClock, lateScope, second } from './late-clock.js'
import { microtasks } from './microtasks.js'
import { settle, track, type TrackedLease } from './track-lease.js'

interface Call {
  readonly signal: AbortSignal
  readonly succeed: (value: string) => void
  readonly fail: (reason: unknown) => void
}

/** A pool whose factory calls settle when told to, whatever their signals say. */
function controlledPool(max: number, validate?: (value: string) => boolean | PromiseLike<boolean>) {
  const calls: Call[] = []
  const destroyed: string[] = []
  const pool = new ResourcePool<string>({
    max,
    create: ({ signal }) => {
      const { promise, resolve, reject } = Promise.withResolvers<string>()
      calls.push({ signal, succeed: resolve, fail: reject })
      return promise
    },
    validate,
    destroy: (value) => {
      destroyed.push(value)
    },
  })
  const call = (index: number): Call => {
    const found = calls[index]
    if (!found) throw new Error(`Expected factory call ${index}`)
    return found
  }
  return { pool, calls, call, destroyed }
}

function snapshot<T>(pool: ResourcePool<T>) {
  const { size, capacity, idle, leased, pending, creating, destroying, closed } = pool
  return { size, capacity, idle, leased, pending, creating, destroying, closed }
}

const empty = {
  size: 0,
  capacity: 2,
  idle: 0,
  leased: 0,
  pending: 0,
  creating: 0,
  destroying: 0,
  closed: false,
}

describe('ResourcePool acquisition', () => {
  it('counts each slot once from creation through destruction', async () => {
    const creation = Promise.withResolvers<string>()
    const destruction = Promise.withResolvers<void>()
    const pool = new ResourcePool({
      max: 2,
      create: () => creation.promise,
      destroy: () => destruction.promise,
    })
    expect(snapshot(pool)).toEqual(empty)
    const waits = [pool.acquire(), pool.acquire(), pool.acquire()]
    expect(snapshot(pool)).toEqual({ ...empty, size: 2, creating: 2, pending: 3 })
    creation.resolve('a')
    const [first, other] = await Promise.all(waits.slice(0, 2))
    expect(snapshot(pool)).toEqual({ ...empty, size: 2, leased: 2, pending: 1 })
    first?.invalidate()
    const retired = first?.release()
    expect(snapshot(pool)).toEqual({ ...empty, size: 2, leased: 1, destroying: 1, pending: 1 })
    await other?.release()
    const third = await waits[2]
    expect(snapshot(pool)).toEqual({ ...empty, size: 2, leased: 1, destroying: 1 })
    await third?.release()
    expect(snapshot(pool)).toEqual({ ...empty, size: 2, idle: 1, destroying: 1 })
    destruction.resolve()
    await retired
    expect(snapshot(pool)).toEqual({ ...empty, size: 1, idle: 1 })
  })

  it('counts a slot whose destruction failed in its size alone', async () => {
    const destroy = () => Promise.reject(new Error('still open'))
    const pool = new ResourcePool({ max: 2, create: () => 'a', destroy })
    const lease = await pool.acquire()
    lease.invalidate()
    await lease.release()
    expect(snapshot(pool)).toEqual({ ...empty, size: 1 })
  })

  it('serves callers in arrival order from whichever resource is ready first', async () => {
    const { pool, calls, call } = controlledPool(2)
    const served: string[] = []
    const hold = Promise.withResolvers<void>()
    const uses = ['first', 'second', 'third'].map((name) =>
      pool.use(async (value) => {
        served.push(`${name} ${value}`)
        await hold.promise
      }),
    )
    expect(calls).toHaveLength(2)
    call(1).succeed('b')
    await settle()
    expect(served).toEqual(['first b'])
    call(0).succeed('a')
    await settle()
    expect(served).toEqual(['first b', 'second a'])
    hold.resolve()
    await Promise.all(uses)
    expect(served).toHaveLength(3)
    expect(calls).toHaveLength(2)
  })

  it('reuses the most recently returned resource first', async () => {
    let next = 0
    const pool = new ResourcePool({ max: 3, create: () => ++next })
    const leases = await Promise.all([pool.acquire(), pool.acquire(), pool.acquire()])
    for (const index of [1, 2, 0]) await leases[index]?.release()
    const again = await Promise.all([pool.acquire(), pool.acquire(), pool.acquire()])
    expect(again.map(({ value }) => value)).toEqual([1, 3, 2])
  })

  it('never starts more creations than callers need or the maximum allows', async () => {
    const { pool, calls, call } = controlledPool(3)
    const first = track(pool.acquire())
    call(0).succeed('a')
    await settle()
    const other = track(pool.acquire())
    await first.lease?.release()
    await settle()
    // The returned resource served the second caller, whose creation now serves the third.
    expect(other.outcome).toBe('a')
    const third = track(pool.acquire())
    expect(calls).toHaveLength(2)
    call(1).succeed('b')
    await settle()
    expect(third.outcome).toBe('b')
    expect(snapshot(pool)).toEqual({ ...empty, capacity: 3, size: 2, leased: 2 })
  })

  it('stores a resource that nobody needs any more', async () => {
    const { pool, call } = controlledPool(2)
    const first = track(pool.acquire())
    call(0).succeed('a')
    await settle()
    const other = track(pool.acquire())
    await first.lease?.release()
    await settle()
    expect(other.outcome).toBe('a')
    expect(call(1).signal.aborted).toBe(false)
    call(1).succeed('b')
    await settle()
    expect(snapshot(pool)).toEqual({ ...empty, size: 2, idle: 1, leased: 1 })
  })
})

describe('ResourcePool factory failure', () => {
  it('rejects only the caller expecting that creation and never retries for it', async () => {
    const { pool, calls, call } = controlledPool(2)
    const error = new Error('refused')
    const waits = [pool.acquire(), pool.acquire(), pool.acquire()].map(track)
    call(0).fail(error)
    await settle()
    expect(waits.map(({ outcome }) => outcome)).toEqual([error, 'pending', 'pending'])
    // The freed slot starts the first creation for the third caller.
    expect(calls).toHaveLength(3)
    call(1).succeed('b')
    call(2).succeed('c')
    await settle()
    expect(waits.map(({ outcome }) => outcome)).toEqual([error, 'b', 'c'])
  })

  it('hands the creation of a caller served early to the next one, with its failure', async () => {
    const { pool, calls, call } = controlledPool(2)
    const error = new Error('refused')
    const waits = [pool.acquire(), pool.acquire()].map(track)
    call(1).succeed('b')
    await settle()
    expect(waits.map(({ outcome }) => outcome)).toEqual(['b', 'pending'])
    call(0).fail(error)
    await settle()
    expect(waits.map(({ outcome }) => outcome)).toEqual(['b', error])
    expect(calls).toHaveLength(2)
    expect(snapshot(pool)).toEqual({ ...empty, size: 1, leased: 1 })
  })

  it('discards a failure that no caller was expecting', async () => {
    const { pool, call } = controlledPool(2)
    const first = track(pool.acquire())
    call(0).succeed('a')
    await settle()
    const other = track(pool.acquire())
    await first.lease?.release()
    await settle()
    call(1).fail(new Error('refused'))
    await settle()
    expect(other.outcome).toBe('a')
    expect(snapshot(pool)).toEqual({ ...empty, size: 1, leased: 1 })
  })

  it('works through a long queue whose factory throws each time', async () => {
    const error = new Error('refused')
    let calls = 0
    const pool = new ResourcePool({
      max: 1,
      create: () => {
        if (calls++ === 0) return 'a'
        throw error
      },
    })
    const lease = await pool.acquire()
    const waits = Array.from({ length: 10_000 }, () => pool.acquire())
    const outcomes = Promise.allSettled(waits)
    lease.invalidate()
    await lease.release()
    expect((await outcomes).every(({ status }) => status === 'rejected')).toBe(true)
    expect(calls).toBe(10_001)
    expect(snapshot(pool)).toEqual({ ...empty, capacity: 1 })
  })

  it('stays consistent when a factory uses the pool or interrupts its own caller', async () => {
    const controller = new AbortController()
    const inner: TrackedLease<string>[] = []
    const seen: unknown[] = []
    let calls = 0
    const pool = new ResourcePool<string>({
      max: 2,
      create: ({ signal }) => {
        if (++calls > 1) return 'second'
        seen.push(snapshot(pool))
        inner.push(track(pool.acquire()))
        controller.abort('stopped')
        seen.push(signal.reason)
        return 'first'
      },
    })
    await expect(pool.acquire({ signal: controller.signal })).rejects.toBe('stopped')
    expect(seen).toEqual([{ ...empty, size: 1, creating: 1, pending: 1 }, 'stopped'])
    await settle()
    expect(inner[0]?.lease?.released).toBe(false)
    expect(snapshot(pool)).toEqual({ ...empty, size: 2, idle: 1, leased: 1 })
  })
})

describe('ResourcePool interruption', () => {
  it.each(['signal', 'scope'] as const)(
    'stops waiting at once, signals the factory and stores its late resource (%s)',
    async (kind) => {
      const { pool, call } = controlledPool(2)
      const { options, interrupt } = interruption(kind)
      const wait = pool.acquire(options)
      expect(call(0).signal.aborted).toBe(false)
      interrupt('stopped')
      expect(call(0).signal.reason).toBe('stopped')
      expect(snapshot(pool)).toEqual({ ...empty, size: 1, creating: 1 })
      await expect(wait).rejects.toBe('stopped')
      call(0).succeed('late')
      await settle()
      expect(snapshot(pool)).toEqual({ ...empty, size: 1, idle: 1 })
      expect(await pool.use((value) => value)).toBe('late')
    },
  )

  it('shows a factory that reads its signal late that its caller has gone', async () => {
    const reasons: unknown[] = []
    const pool = new ResourcePool({
      max: 1,
      create: async (context) => {
        await settle()
        reasons.push(context.signal.reason)
        return 'late'
      },
    })
    const { options, interrupt } = interruption('scope')
    const wait = pool.acquire(options)
    interrupt('stopped')
    await expect(wait).rejects.toBe('stopped')
    await microtasks(20)
    expect(reasons).toEqual(['stopped'])
  })

  it('gives a late resource to a waiting caller without a second creation', async () => {
    const { pool, calls, call } = controlledPool(1)
    const { options, interrupt } = interruption('signal')
    const waits = [pool.acquire(options), pool.acquire()].map(track)
    interrupt('stopped')
    call(0).succeed('late')
    await settle()
    expect(waits.map(({ outcome }) => outcome)).toEqual(['stopped', 'late'])
    expect(calls).toHaveLength(1)
  })

  it('starts a creation for a waiting caller when the interrupted one fails', async () => {
    const { pool, calls, call } = controlledPool(1)
    const { options, interrupt } = interruption('signal')
    const waits = [pool.acquire(options), pool.acquire()].map(track)
    interrupt('stopped')
    await settle()
    expect(calls).toHaveLength(1)
    call(0).fail('stopped')
    await settle()
    expect(waits.map(({ outcome }) => outcome)).toEqual(['stopped', 'pending'])
    expect(call(1).signal.aborted).toBe(false)
    call(1).succeed('b')
    await settle()
    expect(waits[1]?.outcome).toBe('b')
  })

  it('does not rely on a creation that was told to stop when a slot is free', async () => {
    const { pool, calls, call } = controlledPool(2)
    const { options, interrupt } = interruption('signal')
    const first = track(pool.acquire(options))
    interrupt('stopped')
    const other = track(pool.acquire())
    expect(calls).toHaveLength(2)
    call(0).fail('stopped')
    call(1).succeed('b')
    await settle()
    expect([first.outcome, other.outcome]).toEqual(['stopped', 'b'])
  })

  it('rejects before looking for a resource if it was already interrupted', async () => {
    const { pool, calls } = controlledPool(1)
    const options = { signal: AbortSignal.abort('stopped') }
    await expect(pool.acquire(options)).rejects.toBe('stopped')
    expect(calls).toHaveLength(0)
    const idle = new ResourcePool({ max: 1, create: () => 'a' })
    await idle.use(() => {})
    let entered = false
    const use = idle.use(() => {
      entered = true
    }, options)
    await expect(use).rejects.toBe('stopped')
    expect(entered).toBe(false)
    expect(idle.idle).toBe(1)
  })

  it('passes a reserved resource on when its caller is interrupted before the handoff', async () => {
    const pool = new ResourcePool({ max: 1, create: () => 'a' })
    const owner = await pool.acquire()
    const { options, interrupt } = interruption('signal')
    let entered = false
    const interrupted = pool.use(() => {
      entered = true
    }, options)
    const next = track(pool.acquire())
    void owner.release()
    expect(snapshot(pool)).toEqual({ ...empty, capacity: 1, size: 1, leased: 1, pending: 2 })
    interrupt('stopped')
    expect(snapshot(pool)).toEqual({ ...empty, capacity: 1, size: 1, leased: 1, pending: 1 })
    await expect(interrupted).rejects.toBe('stopped')
    expect(entered).toBe(false)
    await settle()
    expect(next.outcome).toBe('a')
  })

  it('stores a reserved resource if nobody else is waiting', async () => {
    const pool = new ResourcePool({ max: 1, create: () => 'a' })
    const owner = await pool.acquire()
    const { options, interrupt } = interruption('scope')
    const wait = pool.acquire(options)
    void owner.release()
    interrupt('stopped')
    expect(snapshot(pool)).toEqual({ ...empty, capacity: 1, size: 1, idle: 1 })
    await expect(wait).rejects.toBe('stopped')
  })

  it('leaves the lease with its owner when the interruption follows the handoff', async () => {
    const pool = new ResourcePool({ max: 1, create: () => 'a' })
    const owner = await pool.acquire()
    const { options, interrupt } = interruption('signal')
    const wait = pool.acquire(options)
    void owner.release()
    // The promise has fulfilled, although its caller has yet to resume.
    await Promise.resolve()
    expect(pool.pending).toBe(0)
    interrupt('late')
    expect(snapshot(pool)).toEqual({ ...empty, capacity: 1, size: 1, leased: 1 })
    await using lease = await wait
    expect(lease.value).toBe('a')
  })

  it('never aborts the signal of a creation that finished', async () => {
    const { pool, call } = controlledPool(1)
    const { options, interrupt } = interruption('signal')
    const wait = track(pool.acquire(options))
    call(0).succeed('a')
    await settle()
    interrupt('late')
    await wait.lease?.release()
    void pool.close()
    expect(call(0).signal.aborted).toBe(false)
  })

  it.each(['returned', 'created', 'failed'])(
    'reports a deadline that expired before a resource was %s even if its timer is late',
    async (event) => {
      const { pool, call } = controlledPool(1)
      const { scope, expire } = lateScope()
      const owner = event === 'returned' ? track(pool.acquire()) : undefined
      if (owner) {
        call(0).succeed('a')
        await settle()
      }
      const overdue = track(pool.acquire({ scope }))
      const next = track(pool.acquire())
      expire()
      if (owner) await owner.lease?.release()
      else if (event === 'created') call(0).succeed('a')
      else call(0).fail(new Error('refused'))
      await settle()
      if (event === 'failed') call(1).succeed('a')
      await settle()
      expect(overdue.outcome).toBeInstanceOf(DeadlineExceededError)
      expect(next.outcome).toBe('a')
      expect(snapshot(pool)).toEqual({ ...empty, capacity: 1, size: 1, leased: 1 })
    },
  )

  it('never calls the factory for a queued caller whose deadline has passed', async () => {
    const { pool, calls, call } = controlledPool(1)
    const owner = track(pool.acquire())
    call(0).succeed('a')
    await settle()
    const { scope, expire } = lateScope()
    const overdue = track(pool.acquire({ scope }))
    const next = track(pool.acquire())
    expire()
    owner.lease?.invalidate()
    await owner.lease?.release()
    await settle()
    expect(overdue.outcome).toBeInstanceOf(DeadlineExceededError)
    expect(calls).toHaveLength(2)
    expect(call(1).signal.aborted).toBe(false)
    call(1).succeed('b')
    await settle()
    expect(next.outcome).toBe('b')
  })

  it('keeps a spare creation for the next caller when the first deadline has passed', async () => {
    const events: string[] = []
    const { pool, calls, call } = controlledPool(2)
    const owner = track(pool.acquire())
    call(0).succeed('a')
    await settle()
    const other = track(pool.acquire())
    const { scope, expire } = lateScope()
    scope.signal.addEventListener('abort', () => events.push('expired'))
    const overdue = track(pool.acquire({ scope }))
    const next = track(pool.acquire())
    expect(calls).toHaveLength(2)
    expire()
    const released = owner.lease?.release()
    events.push('returned')
    await released
    await settle()
    const observed = {
      other: other.outcome,
      overdueRejected: DeadlineExceededError.is(overdue.outcome),
      events: [...events],
      abortedBeforeNotice: call(1).signal.aborted,
      nextBeforeNotice: next.outcome,
    }
    // Notice the late deadline explicitly, as its eventually firing timer would.
    expect(scope.cancellation?.source).toBe('deadline')
    await settle()
    const abortedAfterNotice = call(1).signal.aborted
    const nextAfterNotice = next.outcome
    call(1).succeed('b')
    await settle()
    const nextAfterCreation = next.outcome
    await other.lease?.release()
    await next.lease?.release()
    expect({
      ...observed,
      abortedAfterNotice,
      nextAfterNotice,
      nextAfterCreation,
      factoryCalls: calls.length,
    }).toEqual({
      other: 'a',
      overdueRejected: true,
      events: ['returned', 'expired'],
      abortedBeforeNotice: false,
      nextBeforeNotice: 'pending',
      abortedAfterNotice: false,
      nextAfterNotice: 'pending',
      nextAfterCreation: 'b',
      factoryCalls: 2,
    })
  })

  it('keeps an outstanding creation from an overdue caller during takeover', async () => {
    const { pool, calls, call } = controlledPool(2)
    const first = track(pool.acquire())
    const { scope, expire } = lateScope()
    const overdue = track(pool.acquire({ scope }))
    const next = track(pool.acquire())
    expect(calls).toHaveLength(2)
    expire()
    call(1).succeed('b')
    await settle()
    const initial = [
      first.outcome,
      DeadlineExceededError.is(overdue.outcome),
      call(0).signal.aborted,
      call(1).signal.aborted,
      next.outcome,
    ]
    expect(scope.cancellation?.source).toBe('deadline')
    await settle()
    const noticed = [call(0).signal.aborted, call(1).signal.aborted, next.outcome]
    call(0).succeed('a')
    await settle()
    const final = next.outcome
    await first.lease?.release()
    await next.lease?.release()
    expect({ initial, noticed, final, factoryCalls: calls.length }).toEqual({
      initial: ['b', true, false, false, 'pending'],
      noticed: [false, false, 'pending'],
      final: 'a',
      factoryCalls: 2,
    })
  })

  it('keeps a settled creation counted while its overdue recipient leaves', async () => {
    const { pool, calls, call } = controlledPool(2)
    const first = track(pool.acquire())
    const { scope, expire } = lateScope()
    const seen: number[][] = []
    let reentrant: TrackedLease<string> | undefined
    scope.signal.addEventListener('abort', () => {
      seen.push([pool.size, pool.creating, calls.length])
      reentrant = track(pool.acquire())
      seen.push([pool.size, pool.creating, calls.length])
    })
    const overdue = track(pool.acquire({ scope }))
    expire()
    call(1).succeed('b')
    await settle()
    const initial = [first.outcome, DeadlineExceededError.is(overdue.outcome), reentrant?.outcome]
    call(0).succeed('a')
    if (calls[2]) call(2).succeed('c')
    await settle()
    const final = reentrant?.outcome
    await first.lease?.release()
    await reentrant?.lease?.release()
    expect({ seen, initial, final, factoryCalls: calls.length }).toEqual({
      seen: [
        [2, 2, 2],
        [2, 2, 2],
      ],
      initial: ['b', true, 'pending'],
      final: 'a',
      factoryCalls: 2,
    })
  })

  it('forgets a settled creation when a listener releases a lease as its recipient leaves', async () => {
    const { pool, calls, call } = controlledPool(2)
    const owner = track(pool.acquire())
    call(0).succeed('a')
    await settle()
    const { scope, expire } = lateScope()
    const overdue = track(pool.acquire({ scope }))
    // Scopes notify their newest child first, so this runs while the overdue caller still waits.
    createCancellationScope({ parent: scope }).signal.addEventListener('abort', () => {
      void owner.lease?.release()
    })
    expire()
    call(1).succeed('b')
    await settle()
    expect(overdue.outcome).toBeInstanceOf(DeadlineExceededError)
    expect(snapshot(pool)).toEqual({ ...empty, size: 2, idle: 2 })
    for (const lease of [await pool.acquire(), await pool.acquire()]) {
      lease.invalidate()
      await lease.release()
    }
    const later = track(pool.acquire())
    expect(calls).toHaveLength(3)
    call(2).succeed('c')
    await settle()
    expect(later.outcome).toBe('c')
    await later.lease?.release()
  })

  it.each(['release', 'acquire', 'resize'])(
    'keeps a failed creation from other callers when a listener uses the pool: %s',
    async (action) => {
      const { pool, calls, call } = controlledPool(3)
      const owner = track(pool.acquire())
      call(0).succeed('a')
      await settle()
      const { scope, expire } = lateScope()
      const overdue = track(pool.acquire({ scope }))
      const other = track(pool.acquire())
      const queued = track(pool.acquire())
      const seen: number[][] = []
      const added: TrackedLease<string>[] = []
      // Scopes notify their newest child first, so this runs while the overdue caller still waits.
      createCancellationScope({ parent: scope }).signal.addEventListener('abort', () => {
        void owner.lease?.release()
        if (action === 'acquire') added.push(track(pool.acquire()))
        if (action === 'resize') pool.resize(3)
        seen.push([pool.size, pool.creating, calls.length])
      })
      expire()
      call(1).fail(new Error('refused'))
      await settle()
      call(2).succeed('c')
      if (calls[3]) call(3).succeed('d')
      await settle()
      expect(overdue.outcome).toBeInstanceOf(DeadlineExceededError)
      expect(call(1).signal.aborted).toBe(false)
      expect({ seen, other: other.outcome, queued: queued.outcome }).toEqual({
        seen: [[3, 2, 3]],
        other: 'a',
        queued: 'c',
      })
      expect(added.map(({ outcome }) => outcome)).toEqual(action === 'acquire' ? ['d'] : [])
      for (const { lease } of [other, queued, ...added]) await lease?.release()
      expect(pool.size).toBe(pool.idle)
    },
  )

  it('keeps an outstanding creation from an overdue caller when a check fails', async () => {
    const checking = Promise.withResolvers<boolean>()
    const { pool, calls, call } = controlledPool(2, () => checking.promise)
    const first = track(pool.acquire())
    call(0).succeed('a')
    const other = track(pool.acquire())
    call(1).succeed('b')
    await settle()
    const { scope, expire } = lateScope()
    const overdue = track(pool.acquire({ scope }))
    const next = track(pool.acquire())
    const released = first.lease?.release()
    pool.resize(3)
    await released
    expect(calls).toHaveLength(3)
    expire()
    checking.resolve(false)
    await settle()
    const initial = [
      DeadlineExceededError.is(overdue.outcome),
      call(2).signal.aborted,
      next.outcome,
      calls.length,
    ]
    expect(scope.cancellation?.source).toBe('deadline')
    await settle()
    const abortedAfterNotice = call(2).signal.aborted
    call(2).succeed('c')
    if (calls[3]) call(3).succeed('d')
    await settle()
    const final = next.outcome
    await other.lease?.release()
    await next.lease?.release()
    expect({ initial, abortedAfterNotice, final }).toEqual({
      initial: [true, false, 'pending', 3],
      abortedAfterNotice: false,
      final: 'c',
    })
  })

  it('keeps a settled check counted while its overdue recipient leaves', async () => {
    const checking = Promise.withResolvers<boolean>()
    const { pool, calls, call } = controlledPool(1, () => checking.promise)
    const owner = track(pool.acquire())
    call(0).succeed('a')
    await settle()
    const { scope, expire } = lateScope()
    const overdue = track(pool.acquire({ scope }))
    const released = owner.lease?.release()
    await released
    await settle()
    const seen: number[][] = []
    let reentrant: TrackedLease<string> | undefined
    scope.signal.addEventListener('abort', () => {
      seen.push([pool.size, pool.validating, calls.length])
      reentrant = track(pool.acquire())
      seen.push([pool.size, pool.validating, calls.length])
    })
    expire()
    checking.resolve(false)
    await settle()
    const rejected = DeadlineExceededError.is(overdue.outcome)
    call(1).succeed('b')
    await settle()
    const final = reentrant?.outcome
    await reentrant?.lease?.release()
    expect({ seen, rejected, final, factoryCalls: calls.length }).toEqual({
      seen: [
        [1, 1, 1],
        [1, 1, 1],
      ],
      rejected: true,
      final: 'b',
      factoryCalls: 2,
    })
  })

  it('interrupts overdue callers one after another when their listeners use the pool', async () => {
    const count = 300
    const pool = new ResourcePool({ max: 1, create: () => 'a' })
    const owner = await pool.acquire()
    let depth = 0
    let deepest = 0
    const replacements: Promise<unknown>[] = []
    const callers = Array.from({ length: count }, () => {
      const { scope, expire } = lateScope()
      scope.signal.addEventListener('abort', () => {
        deepest = Math.max(deepest, ++depth)
        replacements.push(pool.use((value) => value))
        depth--
      })
      return { expire, wait: track(pool.acquire({ scope })) }
    })
    for (const { expire } of callers) expire()
    owner.invalidate()
    await owner.release()
    // Listeners that nested once per caller would overflow the stack in a longer queue.
    expect(deepest).toBe(1)
    expect(callers.every(({ wait }) => DeadlineExceededError.is(wait.outcome))).toBe(true)
    expect(await Promise.all(replacements)).toEqual(Array.from({ length: count }, () => 'a'))
    expect(snapshot(pool)).toEqual({ ...empty, capacity: 1, size: 1, idle: 1 })
  })

  it('runs no listener or factory inside the release that frees a slot', async () => {
    const events: string[] = []
    const pool = new ResourcePool({
      max: 1,
      create: () => {
        events.push('create')
        return { [Symbol.dispose]: () => events.push('dispose') }
      },
    })
    const owner = await pool.acquire()
    const { scope, expire } = lateScope()
    scope.signal.addEventListener('abort', () => events.push('expired'))
    const overdue = pool.acquire({ scope })
    const next = pool.acquire()
    expire()
    owner.invalidate()
    const released = owner.release()
    events.push('returned')
    await expect(overdue).rejects.toBeInstanceOf(DeadlineExceededError)
    await released
    await next
    expect(events).toEqual(['create', 'dispose', 'returned', 'expired', 'create'])
  })

  it('stays consistent when a factory uses the pool as its signal aborts', async () => {
    const inner: TrackedLease<string>[] = []
    let calls = 0
    const pool = new ResourcePool<string>({
      max: 2,
      create: ({ signal }) => {
        const name = `resource ${++calls}`
        if (calls > 1) return name
        return new Promise((_, reject) => {
          signal.addEventListener('abort', () => {
            inner.push(track(pool.acquire()))
            reject(signal.reason)
          })
        })
      },
    })
    const { options, interrupt } = interruption('signal')
    const wait = pool.acquire(options)
    interrupt('stopped')
    expect(snapshot(pool)).toEqual({ ...empty, size: 2, creating: 2, pending: 1 })
    await expect(wait).rejects.toBe('stopped')
    await settle()
    expect(inner[0]?.outcome).toBe('resource 2')
    expect(snapshot(pool)).toEqual({ ...empty, size: 1, leased: 1 })
  })

  it('stays consistent when destruction uses or closes the pool', async () => {
    const waits: TrackedLease<string>[] = []
    let next = 0
    const pool = new ResourcePool<string>({
      max: 1,
      create: () => `resource ${++next}`,
      destroy: (value) => {
        if (value === 'resource 1') waits.push(track(pool.acquire()))
        else void pool.close()
      },
    })
    const first = await pool.acquire()
    first.invalidate()
    await first.release()
    await settle()
    expect(waits[0]?.outcome).toBe('resource 2')
    const last = track(pool.acquire())
    waits[0]?.lease?.invalidate()
    await waits[0]?.lease?.release()
    await settle()
    expect(last.outcome).toBeInstanceOf(ClosedError)
    expect(snapshot(pool)).toEqual({ ...empty, capacity: 1, closed: true })
  })

  it.each(['returned', 'destroyed'])(
    'rejects with the error of a failing clock when a resource is %s and serves the next caller',
    async (event) => {
      const failure = new Error('clock failed')
      const { time: working } = lateClock()
      let failing = false
      const time: TimeSource = {
        ...working,
        monotonicNow() {
          if (failing) throw failure
          return working.monotonicNow()
        },
      }
      const scope = createCancellationScope({ deadline: Deadline.after(second, time), time })
      const pool = new ResourcePool({ max: 1, create: () => 'a' })
      const owner = await pool.acquire()
      const waits = [pool.acquire({ scope }), pool.acquire()].map(track)
      failing = true
      if (event === 'destroyed') owner.invalidate()
      await owner.release()
      await settle()
      expect(waits.map(({ outcome }) => outcome)).toEqual([failure, 'a'])
      expect(snapshot(pool)).toEqual({ ...empty, capacity: 1, size: 1, leased: 1 })
    },
  )

  it('rejects invalid interruption sources without calling the factory', async () => {
    const { pool, calls } = controlledPool(1)
    const invalid: WaitOptions = { signal: {} as AbortSignal }
    await expect(pool.acquire(invalid)).rejects.toBeInstanceOf(TypeError)
    await expect(pool.use(() => {}, invalid)).rejects.toBeInstanceOf(TypeError)
    expect(calls).toHaveLength(0)
  })
})

describe('ResourcePool closure', () => {
  it('rejects waiting and future callers and destroys what nobody owns', async () => {
    const { pool, call, destroyed } = controlledPool(3)
    const waits = [pool.acquire(), pool.acquire(), pool.acquire(), pool.acquire()].map(track)
    call(0).succeed('a')
    call(1).succeed('b')
    await settle()
    await waits[1]?.lease?.release()
    await settle()
    // The third caller took the returned resource, so its creation now serves the fourth.
    expect(waits.map(({ outcome }) => outcome)).toEqual(['a', 'b', 'b', 'pending'])
    void waits[2]?.lease?.release()
    void pool.close()
    void pool.close()
    expect(call(2).signal.reason).toBeInstanceOf(ClosedError)
    expect(destroyed).toEqual(['b'])
    expect(snapshot(pool)).toMatchObject({ closed: true, idle: 0, leased: 1, pending: 0 })
    await settle()
    expect(waits[3]?.outcome).toBeInstanceOf(ClosedError)
    await expect(pool.acquire()).rejects.toBeInstanceOf(ClosedError)
    await expect(pool.use(() => {})).rejects.toBeInstanceOf(ClosedError)

    expect(waits[0]?.lease?.value).toBe('a')
    await waits[0]?.lease?.release()
    expect(destroyed).toEqual(['b', 'a'])
    call(2).succeed('late')
    await settle()
    expect(destroyed).toEqual(['b', 'a', 'late'])
    expect(snapshot(pool)).toEqual({ ...empty, capacity: 3, closed: true })
  })

  it('interrupts overdue callers without nesting when their listeners close it too', async () => {
    const pool = new ResourcePool({ max: 1, create: () => 'a' })
    const owner = await pool.acquire()
    let depth = 0
    let deepest = 0
    const callers = Array.from({ length: 300 }, () => {
      const { scope, expire } = lateScope()
      scope.signal.addEventListener('abort', () => {
        deepest = Math.max(deepest, ++depth)
        void pool.close()
        depth--
      })
      return { expire, wait: track(pool.acquire({ scope })) }
    })
    for (const { expire } of callers) expire()
    void pool.close()
    expect(deepest).toBe(1)
    await settle()
    expect(callers.every(({ wait }) => DeadlineExceededError.is(wait.outcome))).toBe(true)
    await owner.release()
    expect(snapshot(pool)).toEqual({ ...empty, capacity: 1, closed: true })
  })

  it('applies overdue deadlines before it closes', async () => {
    const { pool } = controlledPool(1)
    const { scope, expire } = lateScope()
    const overdue = track(pool.acquire({ scope }))
    const next = track(pool.acquire())
    scope.signal.addEventListener('abort', () => void pool.close())
    expire()
    void pool.close()
    await settle()
    expect(overdue.outcome).toBeInstanceOf(DeadlineExceededError)
    expect(next.outcome).toBeInstanceOf(ClosedError)
    expect(snapshot(pool)).toEqual({ ...empty, capacity: 1, size: 1, creating: 1, closed: true })
  })
})

describe('a long pool queue', () => {
  // A linear search or scan for each caller would take billions of steps and time out.
  const callers = 100_000

  it('hands over one resource in arrival order without searching the queue', async () => {
    const pool = new ResourcePool({ max: 1, create: () => 'a' })
    const owner = await pool.acquire()
    let next = 0
    const uses = Array.from({ length: callers }, (_, index) =>
      pool.use(() => {
        if (index !== next++) throw new Error('Expected arrival order')
      }),
    )
    await owner.release()
    await Promise.all(uses)
    expect(next).toBe(callers)
    expect(snapshot(pool)).toEqual({ ...empty, capacity: 1, size: 1, idle: 1 })
  })

  it('unlinks interrupted callers from any position', async () => {
    const pool = new ResourcePool({ max: 1, create: () => 'a' })
    const owner = await pool.acquire()
    const scopes = Array.from({ length: callers }, () => createCancellationScope())
    const outcomes = Promise.allSettled(scopes.map((scope) => pool.acquire({ scope })))
    const last = pool.acquire()
    for (let offset = 0; offset < callers / 2; offset++) {
      scopes[callers / 2 + offset]?.cancel('stopped')
      scopes[callers / 2 - 1 - offset]?.cancel('stopped')
    }
    expect(pool.pending).toBe(1)
    expect((await outcomes).every(({ status }) => status === 'rejected')).toBe(true)
    await owner.release()
    expect((await last).value).toBe('a')
  })
})
