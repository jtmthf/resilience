import { createVirtualClock } from '@resiliencejs/time/testing'
import { Duration } from '@resiliencejs/time'
import { describe, expect, it } from '@fixture/test-runner'
import { ResourcePool, type ResourcePoolDiagnostic } from '../src/index.js'
import { microtasks } from './microtasks.js'

describe('ResourcePool quarantine and reconciliation', () => {
  it('quarantines failed slots, reduces usable capacity and identifies each failure', async () => {
    const firstError = new Error('socket stuck')
    const secondError = new Error('close refused')
    const diagnostics: ResourcePoolDiagnostic<number>[] = []
    let next = 0
    const destroyed: number[] = []
    const pool = new ResourcePool<number>({
      max: 3,
      create: () => ++next,
      destroy: (value) => {
        destroyed.push(value)
        if (value === 1) return Promise.reject(firstError)
        if (value === 2) throw secondError
        return Promise.resolve()
      },
      onDiagnostic: (diagnostic) => diagnostics.push(diagnostic),
    })
    const first = await pool.acquire()
    const second = await pool.acquire()
    first.invalidate()
    second.invalidate()
    await first.release()
    await second.release()

    expect(pool.quarantined).toBe(2)
    expect(pool.capacity).toBe(3)
    expect(pool.usableCapacity).toBe(1)
    expect(pool.size).toBe(2)
    expect(pool.idle).toBe(0)
    const failures = pool.destructionFailures
    expect(failures).toHaveLength(2)
    expect(failures.map(({ error }) => error)).toEqual([firstError, secondError])
    expect(failures.map(({ value }) => value)).toEqual([1, 2])
    expect(destroyed).toEqual([1, 2])

    // Diagnostics carry the same failure records the pool holds, in failure order.
    expect(diagnostics.map(({ type }) => type)).toEqual([
      'destruction.failed',
      'destruction.failed',
    ])
    for (const diagnostic of diagnostics) {
      if (diagnostic.type !== 'destruction.failed')
        throw new Error('Expected destruction diagnostic')
      expect(failures).toContain(diagnostic.failure)
    }

    // While both slots are quarantined, only the remaining usable capacity can be occupied.
    const third = await pool.use((value) => value)
    expect(third).toBe(3)
    expect(next).toBe(3)
    expect(destroyed).toEqual([1, 2])
  })

  it('restores each quarantined slot only once on explicit reconciliation', async () => {
    const failure = new Error('still open')
    const diagnostics: unknown[] = []
    let calls = 0
    const pool = new ResourcePool<number>({
      max: 1,
      create: () => ++calls,
      destroy: (value) => (value === 1 ? Promise.reject(failure) : undefined),
      onDiagnostic: (diagnostic) => diagnostics.push(diagnostic),
    })
    const lease = await pool.acquire()
    lease.invalidate()
    await lease.release()

    expect(pool.quarantined).toBe(1)
    expect(pool.usableCapacity).toBe(0)
    expect(pool.size).toBe(1)
    let entered = false
    const waiting = pool.use((value) => {
      entered = true
      return value
    })
    await microtasks(5)
    expect(entered).toBe(false)
    expect(calls).toBe(1)

    const [record] = pool.destructionFailures
    if (!record) throw new Error('Expected a quarantined failure')
    // Confirmation of independent destruction restores capacity without running destroy again.
    const independentClose = Promise.resolve()
    await independentClose
    expect(pool.reconcile(record)).toBe(true)
    expect(pool.quarantined).toBe(0)
    expect(pool.usableCapacity).toBe(1)
    expect(pool.destructionFailures).toEqual([])
    expect(pool.reconcile(record)).toBe(false)
    expect(pool.reconcile({ error: failure, value: 1 })).toBe(false)

    expect(await waiting).toBe(2)
    expect(entered).toBe(true)
    expect(calls).toBe(2)
    expect(diagnostics).toHaveLength(1)
    expect(pool.size).toBe(1)
    await pool.close()
  })

  it('allows two slots that failed with the same reason to be reconciled independently', async () => {
    const shared = new Error('shared')
    let next = 0
    const pool = new ResourcePool<number>({
      max: 2,
      create: () => ++next,
      destroy: () => Promise.reject(shared),
    })
    await Promise.all([
      pool.use((_value, lease) => {
        lease.invalidate()
      }),
      pool.use((_value, lease) => {
        lease.invalidate()
      }),
    ])
    await microtasks(5)
    expect(pool.quarantined).toBe(2)
    const [first, second] = pool.destructionFailures
    if (!first || !second || first === second) throw new Error('Expected distinct failure records')
    expect(first.error).toBe(second.error)

    expect(pool.reconcile(second)).toBe(true)
    expect(pool.quarantined).toBe(1)
    expect(pool.destructionFailures).toEqual([first])
    expect(pool.reconcile(second)).toBe(false)
    expect(pool.reconcile(first)).toBe(true)
    expect(pool.reconcile(first)).toBe(false)
    expect(pool.quarantined).toBe(0)
    expect(pool.usableCapacity).toBe(2)
    await pool.close()
  })

  it('isolates onDiagnostic failures and supports reconciling inside a diagnostic', async () => {
    const diagnostics: ResourcePoolDiagnostic<string>[] = []
    let reconciledInside = true
    const pool = new ResourcePool<string>({
      max: 2,
      create: () => (diagnostics.length === 0 ? 'a' : 'b'),
      destroy: () => Promise.reject(new Error('close failed')),
      onDiagnostic: (diagnostic) => {
        diagnostics.push(diagnostic)
        if (diagnostic.type !== 'destruction.failed') return
        if (diagnostics.length === 1) {
          // The failure is already quarantined when reported, so a handler can reconcile it now.
          reconciledInside = pool.reconcile(diagnostic.failure)
          throw new Error('handler boom')
        }
        // Returning a promise tests rejection absorption despite the void handler type (no-misused-promises).
        return Promise.reject(new Error('async handler boom')) as unknown as void
      },
    })
    await pool.use((_value, lease) => {
      lease.invalidate()
    })
    expect(reconciledInside).toBe(true)
    expect(pool.quarantined).toBe(0)
    expect(pool.usableCapacity).toBe(2)

    await pool.use((_value, lease) => {
      lease.invalidate()
    })
    await microtasks(5)
    expect(diagnostics).toHaveLength(2)
    expect(pool.quarantined).toBe(1)
    await pool.close()
  })

  it('rejects a non-function onDiagnostic and ignores foreign failure records', async () => {
    expect(
      () =>
        new ResourcePool({
          max: 1,
          create: () => 1,
          onDiagnostic: true as unknown as () => void,
        }),
    ).toThrow(TypeError)

    const failure = new Error('stuck')
    const make = () =>
      new ResourcePool<number>({
        max: 1,
        create: () => 1,
        destroy: () => Promise.reject(failure),
      })
    const first = make()
    const second = make()
    await first.use((_value, lease) => lease.invalidate())
    await second.use((_value, lease) => lease.invalidate())
    const foreign = second.destructionFailures[0]
    if (!foreign) throw new Error('Expected foreign failure')
    expect(first.reconcile(foreign)).toBe(false)
    expect(first.quarantined).toBe(1)
    expect(second.quarantined).toBe(1)
    await first.close()
    // Reconciliation after closure has no slot to restore.
    expect(first.reconcile(foreign)).toBe(false)
    expect(second.reconcile(foreign)).toBe(true)
    await second.close()
  })

  it('clamps usable capacity at zero when resized below quarantine and restores on reconcile', async () => {
    let next = 0
    const pool = new ResourcePool<number>({
      max: 3,
      create: () => ++next,
      destroy: (value) =>
        value >= 2 && value <= 3 ? Promise.reject(new Error(`close ${value}`)) : undefined,
    })
    await pool.warmup(3)
    const a = await pool.acquire()
    const b = await pool.acquire()
    expect([a.value, b.value]).toEqual([3, 2])
    b.invalidate()
    await b.release()
    a.invalidate()
    await a.release()
    await microtasks(5)
    expect(pool.quarantined).toBe(2)
    expect(pool.usableCapacity).toBe(1)

    pool.resize(1)
    await microtasks(5)
    expect(pool.quarantined).toBe(2)
    expect(pool.usableCapacity).toBe(0)
    expect(pool.size).toBe(2)

    for (const failure of pool.destructionFailures) {
      expect(pool.reconcile(failure)).toBe(true)
    }
    expect(pool.quarantined).toBe(0)
    expect(pool.usableCapacity).toBe(1)
    // Capacity is still 1, so callers can still only hold one resource at a time.
    const one = await pool.acquire()
    const waiting = pool.acquire()
    await one.release()
    const last = await waiting
    expect(last.value).toBe(4)
    await last.release()
    await pool.close()
  })

  it('uses growth for new capacity while leaving quarantined slots untouched', async () => {
    let next = 0
    const pool = new ResourcePool<number>({
      max: 1,
      create: () => ++next,
      destroy: (value) => (value === 1 ? Promise.reject(new Error('stuck')) : undefined),
    })
    await pool.use((_value, lease) => lease.invalidate())
    expect(pool.quarantined).toBe(1)
    expect(pool.usableCapacity).toBe(0)

    const waiting = pool.acquire()
    pool.resize(3)
    const lease = await waiting
    expect(lease.value).toBe(2)
    expect(pool.quarantined).toBe(1)
    expect(pool.usableCapacity).toBe(2)
    expect(pool.destructionFailures[0]?.value).toBe(1)
    await lease.release()
    await pool.close()
  })

  it('never automatically retries a quarantined destruction when callers come and go', async () => {
    let destroys = 0
    let creates = 0
    const pool = new ResourcePool<number>({
      max: 2,
      create: () => ++creates,
      destroy: (value) => {
        destroys++
        if (value === 1) return Promise.reject(new Error('stuck'))
        return undefined
      },
    })
    await pool.use((_value, lease) => lease.invalidate())
    await pool.use((value) => value)
    expect(creates).toBe(2)
    expect(destroys).toBe(1)
    expect(pool.quarantined).toBe(1)

    // Two callers arrive: one uses the other idle capacity, and after invalidation another reuses it.
    expect(await pool.use((value) => value)).toBe(2)
    expect(await pool.use((value) => value)).toBe(2)
    await microtasks(10)
    expect(creates).toBe(2)
    expect(destroys).toBe(1)
    expect(pool.quarantined).toBe(1)
    await pool.close()
  })
})

it.each(['before', 'after'])(
  'reuses a slot after shrinking %s expired cleanup fails',
  async (order) => {
    const time = createVirtualClock()
    const cleanup = Promise.withResolvers<void>()
    const check = Promise.withResolvers<boolean>()
    let created = 0
    const pool = new ResourcePool({
      max: 1,
      time,
      idleTimeout: '1s',
      create: () => ++created,
      validate: () => check.promise,
      destroy: (value) => (value === 1 ? cleanup.promise : undefined),
    })
    await pool.warmup(1)
    const controller = new AbortController()
    const abandoned = pool.acquire({ signal: controller.signal })
    await microtasks(1)
    controller.abort('left')
    await expect(abandoned).rejects.toBe('left')
    const waiting = pool.acquire()
    check.resolve(true)
    const lease = await waiting
    expect(lease.value).toBe(1)
    await lease.release()
    time.advanceBy(Duration.seconds(1))
    expect(pool.destroying).toBe(1)
    if (order === 'before') pool.resize(0)
    cleanup.reject('still open')
    await microtasks(2)
    if (order === 'after') pool.resize(0)
    expect(pool.size).toBe(1)
    const [failure] = pool.destructionFailures
    if (!failure) throw new Error('Expected quarantine')
    const replacement = pool.acquire()
    expect(pool.reconcile(failure)).toBe(true)
    expect(pool.size).toBe(0)
    expect(pool.pending).toBe(1)
    pool.resize(1)
    const next = await replacement
    expect(next.value).toBe(2)
    await next.release()
    await pool.close()
    expect(pool.size).toBe(0)
  },
)
