import { describe, expect, it } from '@fixture/test-runner'
import { DeadlineExceededError } from '@resiliencejs/cancellation'
import { ClosedError, LeaseReleasedError, ResourcePool } from '../src/index.js'
import { createVirtualClock } from '@resiliencejs/time/testing'
import { lateClock, lateScope, second } from './late-clock.js'
import { settle, track } from './track-lease.js'

/** Creates numbered resources at once. Each check settles when told to. */
function controlledPool(max: number) {
  const checks: (PromiseWithResolvers<boolean> & { readonly value: number })[] = []
  const destroyed: number[] = []
  let created = 0
  const pool = new ResourcePool<number>({
    max,
    create: () => ++created,
    validate: (value) => {
      const check = { ...Promise.withResolvers<boolean>(), value }
      checks.push(check)
      return check.promise
    },
    destroy: (value) => {
      destroyed.push(value)
    },
  })
  const check = (index: number) => {
    const found = checks[index]
    if (!found) throw new Error(`Expected check ${index}`)
    return found
  }
  const counts = () => {
    const { size, idle, leased, pending, creating, validating, destroying } = pool
    return { size, idle, leased, pending, creating, validating, destroying }
  }
  /** Leaves this many resources idle, the highest number returned last. */
  const fill = async (count: number) => {
    const leases = await Promise.all(Array.from({ length: count }, () => pool.acquire()))
    for (const lease of leases) await lease.release()
  }
  return { pool, checks, check, destroyed, counts, fill, created: () => created }
}

const empty = {
  size: 0,
  idle: 0,
  leased: 0,
  pending: 0,
  creating: 0,
  validating: 0,
  destroying: 0,
}

describe('ResourcePool validation', () => {
  it('checks a recycled resource but trusts one that comes straight from the factory', async () => {
    const checked: number[] = []
    let next = 0
    const pool = new ResourcePool({
      max: 1,
      create: () => ++next,
      validate: (value) => {
        checked.push(value)
        return true
      },
    })
    expect(await pool.use((value) => value)).toBe(1)
    expect(checked).toEqual([])
    expect(await pool.use((value) => value)).toBe(1)
    expect(checked).toEqual([1])
  })

  it('checks a resource that was idle since its late creation', async () => {
    const creation = Promise.withResolvers<string>()
    const checked: string[] = []
    const pool = new ResourcePool({
      max: 1,
      create: () => creation.promise,
      validate: (value) => checked.push(value) > 0,
    })
    const controller = new AbortController()
    const abandoned = pool.acquire({ signal: controller.signal })
    controller.abort('left')
    await expect(abandoned).rejects.toBe('left')
    creation.resolve('late')
    await settle()
    expect(pool.idle).toBe(1)
    expect(await pool.use((value) => value)).toBe('late')
    expect(checked).toEqual(['late'])
  })

  it('counts the slot and lends nothing until the check passes', async () => {
    const { pool, check, counts, fill } = controlledPool(1)
    await fill(1)
    const caller = track(pool.acquire())
    expect(counts()).toEqual({ ...empty, size: 1, validating: 1, pending: 1 })
    await settle()
    expect(caller.outcome).toBe('pending')
    check(0).resolve(true)
    await settle()
    expect(caller.outcome).toBe(1)
    expect(counts()).toEqual({ ...empty, size: 1, leased: 1 })
  })

  it('discards each unhealthy candidate once and then trusts a new resource', async () => {
    const { pool, checks, check, destroyed, fill, created } = controlledPool(3)
    await fill(3)
    const caller = track(pool.acquire())
    for (const index of [0, 1, 2]) {
      await settle()
      expect(checks).toHaveLength(index + 1)
      check(index).resolve(false)
    }
    await settle()
    expect(checks.map(({ value }) => value)).toEqual([3, 2, 1])
    expect(destroyed).toEqual([3, 2, 1])
    expect(caller.outcome).toBe(4)
    expect(created()).toBe(4)
  })

  it('discards a candidate whose check throws, rejects or returns anything but true', async () => {
    const failure = new Error('unreachable')
    const checks: (() => boolean | Promise<boolean>)[] = [
      () => {
        throw failure
      },
      () => Promise.reject(failure),
      () => false,
      // A JavaScript caller can forget to return a result.
      () => undefined as unknown as boolean,
    ]
    for (const validate of checks) {
      const destroyed: number[] = []
      let next = 0
      const pool = new ResourcePool({
        max: 1,
        create: () => ++next,
        validate,
        destroy: (value) => void destroyed.push(value),
      })
      await pool.use(() => {})
      expect(await pool.use((value) => value)).toBe(2)
      expect(destroyed).toEqual([1])
      expect(pool.destructionFailures).toEqual([])
    }
  })

  it('rejects with the factory error when the replacement fails, without another attempt', async () => {
    const failure = new Error('refused')
    let calls = 0
    const pool = new ResourcePool({
      max: 2,
      create: () => {
        if (++calls > 1) throw failure
        return calls
      },
      validate: () => false,
    })
    await pool.use(() => {})
    await expect(pool.acquire()).rejects.toBe(failure)
    expect(calls).toBe(2)
    expect(pool.size).toBe(0)
  })

  it('replaces a candidate only once a slot is free', async () => {
    const destruction = Promise.withResolvers<void>()
    let calls = 0
    const pool = new ResourcePool({
      max: 1,
      create: () => ++calls,
      validate: () => false,
      destroy: () => destruction.promise,
    })
    await pool.use(() => {})
    const next = pool.use((value) => value)
    await settle()
    expect([calls, pool.size, pool.destroying]).toEqual([1, 1, 1])
    destruction.resolve()
    expect(await next).toBe(2)
  })

  it('checks a returned resource before the next caller gets it, without delaying release', async () => {
    const { pool, checks, check } = controlledPool(1)
    const lease = await pool.acquire()
    const waiting = track(pool.acquire())
    const released = lease.release()
    // The check runs outside the release that causes it.
    expect(checks).toHaveLength(0)
    expect(pool.validating).toBe(1)
    await released
    await settle()
    expect(waiting.outcome).toBe('pending')
    check(0).resolve(true)
    await settle()
    expect(waiting.outcome).toBe(1)
  })

  it('serves callers in arrival order from whichever check or creation ends first', async () => {
    const creation = Promise.withResolvers<string>()
    const checks: PromiseWithResolvers<boolean>[] = []
    let calls = 0
    const pool = new ResourcePool<string>({
      max: 2,
      create: () => (++calls === 1 ? 'old' : creation.promise),
      validate: () => {
        const check = Promise.withResolvers<boolean>()
        checks.push(check)
        return check.promise
      },
    })
    await pool.use(() => {})
    const served: string[] = []
    const uses = ['first', 'second'].map((name) =>
      pool.use((value) => void served.push(`${name} ${value}`)),
    )
    creation.resolve('new')
    await settle()
    // The caller whose candidate was still being checked arrived first.
    expect(served[0]).toBe('first new')
    checks.forEach(({ resolve }) => resolve(true))
    await settle()
    checks.forEach(({ resolve }) => resolve(true))
    await Promise.all(uses)
    expect(served).toHaveLength(2)
  })
})

describe('ResourcePool interruption during validation', () => {
  it('keeps the candidate and offers its result to the next caller', async () => {
    const { pool, checks, check, counts, fill } = controlledPool(1)
    await fill(1)
    const controller = new AbortController()
    const abandoned = track(pool.acquire({ signal: controller.signal }))
    await settle()
    controller.abort('left')
    await settle()
    expect(abandoned.outcome).toBe('left')
    expect(counts()).toEqual({ ...empty, size: 1, validating: 1 })
    const next = track(pool.acquire())
    await settle()
    expect(next.outcome).toBe('pending')
    check(0).resolve(true)
    await settle()
    expect(next.outcome).toBe(1)
    expect(checks).toHaveLength(1)
  })

  it('does not rely on an abandoned check while another resource or slot is free', async () => {
    const { pool, checks, check, fill, created } = controlledPool(3)
    await fill(2)
    for (const candidate of [2, 1]) {
      const controller = new AbortController()
      const abandoned = track(pool.acquire({ signal: controller.signal }))
      await settle()
      expect(checks.at(-1)?.value).toBe(candidate)
      controller.abort('left')
      await settle()
      expect(abandoned.outcome).toBe('left')
    }
    // Neither check has settled, so a new resource serves the next caller.
    expect((await pool.acquire()).value).toBe(3)
    expect(created()).toBe(3)
    // The pool is now full, so whichever check ends first serves the one after.
    const last = track(pool.acquire())
    check(1).resolve(true)
    await settle()
    expect(last.outcome).toBe(1)
  })

  it('leaves a resource idle rather than check it for an overdue caller', async () => {
    const { pool, checks, check, counts, fill } = controlledPool(3)
    await fill(3)
    const first = track(pool.acquire())
    const { scope, expire } = lateScope()
    const overdue = track(pool.acquire({ scope }))
    await settle()
    expire()
    // The first caller takes over the other check, so the overdue one needs another supply.
    check(0).resolve(false)
    await settle()
    expect(overdue.outcome).toBeInstanceOf(DeadlineExceededError)
    expect(checks).toHaveLength(2)
    expect(counts()).toEqual({ ...empty, size: 2, idle: 1, pending: 1, validating: 1 })
    check(1).resolve(true)
    await settle()
    expect(first.outcome).toBe(check(1).value)
    await first.lease?.release()
  })

  it('stores a healthy candidate that nobody needs and checks it again later', async () => {
    const { pool, checks, check, counts, fill } = controlledPool(1)
    await fill(1)
    const controller = new AbortController()
    track(pool.acquire({ signal: controller.signal }))
    await settle()
    controller.abort('left')
    check(0).resolve(true)
    await settle()
    expect(counts()).toEqual({ ...empty, size: 1, idle: 1 })
    track(pool.acquire())
    await settle()
    expect(checks).toHaveLength(2)
  })

  it('destroys an unhealthy candidate that nobody needs without replacing it', async () => {
    const { pool, check, destroyed, counts, fill, created } = controlledPool(1)
    await fill(1)
    const controller = new AbortController()
    track(pool.acquire({ signal: controller.signal }))
    await settle()
    controller.abort('left')
    check(0).resolve(false)
    await settle()
    expect(destroyed).toEqual([1])
    expect(counts()).toEqual(empty)
    expect(created()).toBe(1)
  })

  it('passes a checked resource on when its caller leaves before the handoff', async () => {
    const { pool, checks, check, fill } = controlledPool(1)
    await fill(1)
    const { scope, expire } = lateScope()
    const late = track(pool.acquire({ scope }))
    const next = track(pool.acquire())
    await settle()
    // Only the last check before the handoff can notice this deadline.
    expire()
    check(0).resolve(true)
    await settle()
    expect(late.outcome).toBeInstanceOf(Error)
    expect(next.outcome).toBe(1)
    expect(checks).toHaveLength(1)
  })

  it('destroys the candidate after closure, even if it is healthy', async () => {
    const { pool, checks, check, destroyed, fill } = controlledPool(2)
    await fill(2)
    const checked = track(pool.acquire())
    await settle()
    const unchecked = track(pool.acquire())
    void pool.close()
    await settle()
    expect(checked.outcome).toBeInstanceOf(ClosedError)
    expect(unchecked.outcome).toBeInstanceOf(ClosedError)
    // The second check had yet to start, so its result could not matter.
    expect(checks).toHaveLength(1)
    expect(destroyed).toEqual([1])
    expect(pool.validating).toBe(1)
    check(0).resolve(true)
    await settle()
    expect(destroyed).toEqual([1, 2])
    expect(pool.size).toBe(0)
  })

  it('stays consistent when a check uses or closes the pool', async () => {
    let action = () => {}
    const inner: Promise<unknown>[] = []
    let next = 0
    const pool = new ResourcePool({
      max: 2,
      create: () => ++next,
      validate: () => {
        action()
        return true
      },
    })
    await pool.use(() => {})
    action = () => {
      action = () => {}
      inner.push(pool.use((value) => value))
    }
    await pool.use(() => {})
    await Promise.all(inner)
    expect(pool.size).toBe(pool.idle)
    action = () => void pool.close()
    await expect(pool.use(() => {})).rejects.toBeInstanceOf(ClosedError)
    await settle()
    expect(pool.size).toBe(0)
  })
})

describe('ResourcePool validation while capacity and idle time change', () => {
  it('destroys even a healthy candidate after a shrink and keeps its caller waiting', async () => {
    const { pool, check, destroyed, fill } = controlledPool(1)
    await fill(1)
    const caller = track(pool.acquire())
    await settle()
    pool.resize(0)
    expect(pool.validating).toBe(1)
    check(0).resolve(true)
    await settle()
    expect(destroyed).toEqual([1])
    expect([caller.outcome, pool.size]).toEqual(['pending', 0])
    pool.resize(1)
    await settle()
    expect(caller.outcome).toBe(2)
  })

  it('destroys an excess resource on return without checking it', async () => {
    const { pool, checks, destroyed } = controlledPool(1)
    const lease = await pool.acquire()
    track(pool.acquire())
    pool.resize(0)
    await lease.release()
    expect(destroyed).toEqual([1])
    expect(checks).toHaveLength(0)
  })

  it('replaces an expired resource without checking it, even if the timer is late', async () => {
    const { time, advance } = lateClock()
    let [created, checks] = [0, 0]
    const pool = new ResourcePool({
      max: 1,
      time,
      idleTimeout: second,
      create: () => ++created,
      validate: () => ++checks > 0,
    })
    await pool.warmup(1)
    advance()
    expect(await pool.use((value) => value)).toBe(2)
    expect(checks).toBe(0)
  })

  it('stays consistent when cancelling the idle timer interrupts the caller', async () => {
    const clock = createVirtualClock()
    const controller = new AbortController()
    const pool = new ResourcePool({
      max: 1,
      create: () => 1,
      validate: () => true,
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
    await settle()
    expect([pool.size, pool.idle, pool.pending]).toEqual([1, 1, 0])
    expect(await pool.use((value) => value)).toBe(1)
    void pool.close()
    expect(clock.pendingTimerCount).toBe(0)
  })
})

describe('lease invalidation', () => {
  it('destroys the resource without a check, even if the callback fails', async () => {
    const { pool, checks, destroyed } = controlledPool(1)
    const failure = new Error('connection reset')
    const work = pool.use((value, lease) => {
      lease.invalidate()
      lease.invalidate()
      expect(lease.value).toBe(value)
      throw failure
    })
    const next = pool.use((value) => value)
    await expect(work).rejects.toBe(failure)
    expect(await next).toBe(2)
    expect(destroyed).toEqual([1])
    expect(checks).toHaveLength(0)
  })

  it('has no effect after release, when the resource can belong to someone else', async () => {
    const pool = new ResourcePool({ max: 1, create: () => ({}) })
    const first = await pool.acquire()
    const resource = first.value
    await first.release()
    const next = await pool.acquire()
    first.invalidate()
    expect(() => first.value).toThrow(LeaseReleasedError)
    await next.release()
    expect(await pool.use((value) => value)).toBe(resource)
  })
})

it('works through a long queue whose recycled resources are all unhealthy', async () => {
  let next = 0
  const pool = new ResourcePool({ max: 1, create: () => ++next, validate: () => false })
  const callers = 5_000
  const values = await Promise.all(
    Array.from({ length: callers }, () => pool.use((value) => value)),
  )
  expect(values).toEqual(Array.from({ length: callers }, (_, index) => index + 1))
})

it('requires a function to validate with', () => {
  const validate: unknown = true
  expect(() => new ResourcePool({ max: 1, create: () => 1, validate: validate as never })).toThrow(
    TypeError,
  )
})
