import { createCancellationScope, DeadlineExceededError } from '@resiliencejs/cancellation'
import { Deadline, Duration } from '@resiliencejs/time'
import { createVirtualClock } from '@resiliencejs/time/testing'
import { describe, expect, it } from '@fixture/test-runner'
import { ClosedError, ResourcePool, type ResourcePoolDiagnostic } from '../src/index.js'
import { lateScope } from './late-clock.js'
import { microtasks } from './microtasks.js'
import { track } from './track-lease.js'

function controlledPool(max: number) {
  const creations: (PromiseWithResolvers<number> & { readonly signal: AbortSignal })[] = []
  const destructions = new Map<number, PromiseWithResolvers<void>>()
  const destroyed: number[] = []
  const pool = new ResourcePool<number>({
    max,
    create: ({ signal }) => {
      const creation = { ...Promise.withResolvers<number>(), signal }
      creations.push(creation)
      return creation.promise
    },
    destroy: (value) => {
      destroyed.push(value)
      const destruction = Promise.withResolvers<void>()
      destructions.set(value, destruction)
      return destruction.promise
    },
  })
  return { pool, creations, destructions, destroyed }
}

function gatedDestroyPool(max: number) {
  let next = 0
  const destroyed: number[] = []
  const destructions = new Map<number, PromiseWithResolvers<void>>()
  const pool = new ResourcePool<number>({
    max,
    create: () => ++next,
    destroy: (value) => {
      destroyed.push(value)
      const destruction = Promise.withResolvers<void>()
      destructions.set(value, destruction)
      return destruction.promise
    },
  })
  return { pool, destroyed, destructions }
}

describe('ResourcePool close and drain', () => {
  it('rejects admission immediately and drains borrowed and late created resources before settling', async () => {
    const { pool, creations, destructions, destroyed } = controlledPool(2)
    const first = pool.acquire()
    creations[0]?.resolve(1)
    const borrowed = await first
    const waiting = track(pool.acquire())
    expect(pool.creating).toBe(1)

    const closing = pool.close()
    expect(closing).toBeInstanceOf(Promise)
    expect(pool.close()).toBe(closing)
    expect(pool.closed).toBe(true)
    expect(pool.usableCapacity).toBe(0)
    expect(pool.pending).toBe(0)
    expect(pool.creating).toBe(1)
    expect(pool.idle).toBe(0)
    expect(destroyed).toEqual([])
    expect(creations[1]?.signal.aborted).toBe(true)
    expect(creations[1]?.signal.reason).toBeInstanceOf(ClosedError)
    await expect(pool.acquire()).rejects.toBeInstanceOf(ClosedError)
    await expect(pool.use(() => 1)).rejects.toBeInstanceOf(ClosedError)
    await microtasks(5)
    expect(waiting.outcome).toBeInstanceOf(ClosedError)

    let settled = false
    void closing.then(() => {
      settled = true
    })
    expect(borrowed.value).toBe(1)
    const releasing = borrowed.release()
    expect(destroyed).toEqual([1])
    await microtasks(5)
    expect(settled).toBe(false)

    creations[1]?.resolve(2)
    await microtasks(5)
    expect(destroyed).toEqual([1, 2])
    expect(pool.creating).toBe(0)
    expect(pool.destroying).toBe(2)
    destructions.get(1)?.resolve()
    await microtasks(5)
    expect(settled).toBe(false)
    expect(pool.size).toBe(1)

    destructions.get(2)?.resolve()
    await releasing
    await closing
    expect(settled).toBe(true)
    expect(pool.size).toBe(0)
    expect(pool.destroying).toBe(0)
    expect(destroyed).toEqual([1, 2])
  })

  it('destroys idle resources at once and preserves callback outcomes during close', async () => {
    const { pool, destructions, destroyed } = gatedDestroyPool(2)
    await pool.warmup(2)
    expect(pool.idle).toBe(2)

    const workDone = Promise.withResolvers<string>()
    const used = pool.use(() => workDone.promise)
    expect(pool.idle).toBe(1)
    expect(pool.leased).toBe(1)

    const closing = pool.close()
    expect(destroyed).toEqual([1])
    expect(pool.idle).toBe(0)

    workDone.resolve('paid')
    await microtasks(10)
    expect(destroyed).toEqual([1, 2])

    let settled = false
    void closing.then(() => {
      settled = true
    })
    destructions.get(1)?.resolve()
    await microtasks(5)
    expect(settled).toBe(false)
    destructions.get(2)?.resolve()
    expect(await used).toBe('paid')
    await closing
    expect(settled).toBe(true)
    expect(pool.size).toBe(0)
    expect(pool.closed).toBe(true)
  })

  it('cancels factory signals and absorbs collateral abort rejections without failing close', async () => {
    const { pool, creations } = controlledPool(2)
    const first = track(pool.acquire())
    const second = track(pool.acquire())
    expect(creations).toHaveLength(2)

    const closing = pool.close()
    const closeReason: unknown = creations[0]?.signal.reason
    expect(closeReason).toBeInstanceOf(ClosedError)
    expect(creations[0]?.signal.aborted).toBe(true)
    expect(creations[1]?.signal.aborted).toBe(true)

    creations[0]?.reject(closeReason)
    creations[1]?.reject(new DOMException('Aborted', 'AbortError'))
    await closing
    expect(pool.size).toBe(0)
    expect(first.outcome).toBeInstanceOf(ClosedError)
    expect(second.outcome).toBeInstanceOf(ClosedError)
  })

  it('interrupts one close wait without stopping cleanup or other close waits', async () => {
    const { pool, destructions, destroyed } = gatedDestroyPool(2)
    await pool.warmup(2)
    const owner = await pool.acquire()
    expect(owner.value).toBe(2)

    const controller = new AbortController()
    const scope = createCancellationScope()
    const interrupted = pool.close({ signal: controller.signal })
    const scopeClosed = pool.close({ scope })
    const plain = pool.close()

    expect(interrupted).not.toBe(plain)
    expect(pool.close()).toBe(plain)
    expect(destroyed).toEqual([1])
    expect(owner.released).toBe(false)

    controller.abort('caller stopped waiting')
    scope.cancel('scope stopped waiting')
    await expect(interrupted).rejects.toBe('caller stopped waiting')
    await expect(scopeClosed).rejects.toBe('scope stopped waiting')
    expect(pool.closed).toBe(true)
    expect(owner.released).toBe(false)

    const pre = new AbortController()
    pre.abort('already gone')
    await expect(pool.close({ signal: pre.signal })).rejects.toBe('already gone')
    const preScope = createCancellationScope()
    preScope.cancel('scope already gone')
    await expect(pool.close({ scope: preScope })).rejects.toBe('scope already gone')

    let drained = false
    void plain.then(() => {
      drained = true
    })
    const releasing = owner.release()
    expect(destroyed).toEqual([1, 2])
    destructions.get(1)?.resolve()
    await microtasks(10)
    expect(drained).toBe(false)
    expect(pool.size).toBe(1)

    destructions.get(2)?.resolve()
    await releasing
    await plain
    expect(drained).toBe(true)
    expect(pool.size).toBe(0)
    scope.dispose()
    preScope.dispose()
  })

  it('closes the pool even when close wait options are invalid', async () => {
    const pool = new ResourcePool({ max: 1, create: () => 'a' })
    await expect(pool.close({ signal: {} as AbortSignal })).rejects.toBeInstanceOf(TypeError)
    expect(pool.closed).toBe(true)
  })

  it('waits for all tracked work through asynchronous disposal', async () => {
    const destroyed: number[] = []
    let releaseDestroy: (() => void) | undefined
    let outside: ResourcePool<number> | undefined
    {
      await using pool = new ResourcePool<number>({
        max: 1,
        create: () => 7,
        destroy: (value) => {
          destroyed.push(value)
          return new Promise<void>((resolve) => {
            releaseDestroy = resolve
          })
        },
      })
      outside = pool
      await pool.warmup(1)
      const lease = await pool.acquire()
      void lease.release()
      expect(pool.closed).toBe(false)
      void microtasks(10).then(() => releaseDestroy?.())
    }
    expect(destroyed).toEqual([7])
    if (outside === undefined) throw new Error('Expected the pool to exist')
    expect(outside.closed).toBe(true)
    expect(outside.size).toBe(0)
    await outside[Symbol.asyncDispose]()
    expect(outside.size).toBe(0)
  })

  it('waits for an in-flight validation and destroys its result after close', async () => {
    const check = Promise.withResolvers<boolean>()
    const destroyed: number[] = []
    let checks = 0
    const pool = new ResourcePool<number>({
      max: 1,
      create: () => 5,
      validate: () => {
        checks++
        return check.promise
      },
      destroy: (value) => {
        destroyed.push(value)
      },
    })
    await pool.use(() => {})
    const borrower = track(pool.acquire())
    expect(pool.validating).toBe(1)
    await microtasks(2)
    expect(checks).toBe(1)

    const closing = pool.close()
    expect(pool.validating).toBe(1)
    expect(pool.size).toBe(1)
    check.resolve(true)
    await closing
    expect(borrower.outcome).toBeInstanceOf(ClosedError)
    expect(destroyed).toEqual([5])
    expect(pool.size).toBe(0)
    expect(checks).toBe(1)
  })

  it('rejects close with one shutdown failure unchanged only after all work drains', async () => {
    const failure = new Error('close stuck')
    const diagnostics: ResourcePoolDiagnostic<number>[] = []
    const destructions = new Map<number, PromiseWithResolvers<void>>()
    const destroyed: number[] = []
    let next = 0
    const pool = new ResourcePool<number>({
      max: 2,
      create: () => ++next,
      destroy: (value) => {
        destroyed.push(value)
        const destruction = Promise.withResolvers<void>()
        destructions.set(value, destruction)
        return destruction.promise
      },
      onDiagnostic: (diagnostic) => diagnostics.push(diagnostic),
    })
    await pool.warmup(2)
    const borrower = await pool.acquire()
    expect(pool.idle).toBe(1)

    const closing = pool.close()
    const outcome = closing.then(
      () => 'resolved',
      (reason: unknown) => reason,
    )
    expect(destroyed).toEqual([1])
    destructions.get(1)?.reject(failure)
    await microtasks(5)
    // The idle cleanup already failed, but the borrower still holds resource 2.
    expect(pool.quarantined).toBe(0)
    expect(pool.destructionFailures).toEqual([])
    expect(pool.leased).toBe(1)
    expect(diagnostics).toHaveLength(1)

    let reported = false
    void outcome.then(() => {
      reported = true
    })
    await microtasks(5)
    expect(reported).toBe(false)

    const releasing = borrower.release()
    destructions.get(2)?.resolve()
    await releasing
    expect(await outcome).toBe(failure)
    expect(pool.size).toBe(0)
    expect(pool.closed).toBe(true)
    expect(diagnostics).toHaveLength(1)
    const first = diagnostics[0]
    if (first?.type !== 'destruction.failed') throw new Error('Expected destruction diagnostic')
    expect(first.failure.error).toBe(failure)
    expect(first.failure.value).toBe(1)
  })

  it('combines shutdown failures in failure order and preserves application errors', async () => {
    const closeErr1 = new Error('close 1 failed')
    const closeErr2 = new Error('close 2 failed')
    const workFailure = new Error('payment declined')
    const destructions = new Map<number, PromiseWithResolvers<void>>()
    const diagnostics: ResourcePoolDiagnostic<number>[] = []
    let next = 0
    const pool = new ResourcePool<number>({
      max: 2,
      create: () => ++next,
      destroy: (value) => {
        const destruction = Promise.withResolvers<void>()
        destructions.set(value, destruction)
        return destruction.promise
      },
      onDiagnostic: (diagnostic) => diagnostics.push(diagnostic),
    })
    await pool.warmup(2)
    const holdWork = Promise.withResolvers<void>()
    const used = pool.use(async (_value, lease) => {
      await holdWork.promise
      lease.invalidate()
      throw workFailure
    })
    const closing = pool.close()
    const outcome = closing.then(
      () => 'resolved',
      (reason: unknown) => reason,
    )
    holdWork.resolve()
    await microtasks(10)
    expect(destructions.size).toBe(2)

    // Resource 2's cleanup fails first, then resource 1's.
    destructions.get(2)?.reject(closeErr2)
    destructions.get(1)?.reject(closeErr1)
    await expect(used).rejects.toBe(workFailure)
    const result = await outcome
    if (!(result instanceof AggregateError)) throw new Error('Expected AggregateError')
    expect(result.errors).toHaveLength(2)
    expect(result.errors[0]).toBe(closeErr2)
    expect(result.errors[1]).toBe(closeErr1)
    expect(diagnostics).toHaveLength(2)
    expect(pool.size).toBe(0)
    // Repeated close calls share the same terminal rejection.
    await expect(pool.close()).rejects.toBe(result)
  })

  it('ends quarantine at closure and excludes failed slots from size after close', async () => {
    const early = new Error('early close failed')
    const destroyCalls: number[] = []
    const diagnostics: ResourcePoolDiagnostic<number>[] = []
    let next = 0
    const pool = new ResourcePool<number>({
      max: 2,
      create: () => ++next,
      destroy: (value) => {
        destroyCalls.push(value)
        if (value === 1) return Promise.reject(early)
        return Promise.resolve()
      },
      onDiagnostic: (diagnostic) => diagnostics.push(diagnostic),
    })
    await pool.use((_value, lease) => lease.invalidate())
    await pool.use(() => {})
    expect(pool.quarantined).toBe(1)
    expect(pool.size).toBe(2)
    expect(pool.usableCapacity).toBe(1)
    const [oldRecord] = pool.destructionFailures
    if (!oldRecord) throw new Error('Expected quarantined failure')
    expect(diagnostics).toHaveLength(1)

    const closing = pool.close()
    expect(pool.quarantined).toBe(0)
    expect(pool.destructionFailures).toEqual([])
    expect(pool.usableCapacity).toBe(0)
    // Only resource 2, being destroyed right now, still occupies a slot.
    expect(pool.size).toBe(1)
    expect(pool.reconcile(oldRecord)).toBe(false)

    await closing
    expect(pool.size).toBe(0)
    expect(pool.quarantined).toBe(0)
    expect(destroyCalls).toEqual([1, 2])
    expect(diagnostics).toHaveLength(1)
  })

  it('delivers warmup factory failures to warmup without duplicating diagnostics', async () => {
    const warmupError = new Error('warm failed')
    const calls: (PromiseWithResolvers<number> & { readonly signal: AbortSignal })[] = []
    const diagnostics: ResourcePoolDiagnostic<number>[] = []
    const pool = new ResourcePool<number>({
      max: 1,
      create: ({ signal }) => {
        const call = { ...Promise.withResolvers<number>(), signal }
        calls.push(call)
        return call.promise
      },
      onDiagnostic: (diagnostic) => diagnostics.push(diagnostic),
    })
    const warming = pool.warmup(1)
    expect(calls).toHaveLength(1)
    calls[0]?.reject(warmupError)
    await expect(warming).rejects.toBe(warmupError)
    expect(diagnostics).toEqual([])
    expect(pool.size).toBe(0)
    await pool.close()
  })

  it('reports an unclaimed factory failure after close to both diagnostics and close', async () => {
    const factoryError = new Error('handshake failed')
    const calls: (PromiseWithResolvers<number> & { readonly signal: AbortSignal })[] = []
    const diagnostics: ResourcePoolDiagnostic<number>[] = []
    const pool = new ResourcePool<number>({
      max: 1,
      create: ({ signal }) => {
        const call = { ...Promise.withResolvers<number>(), signal }
        calls.push(call)
        return call.promise
      },
      onDiagnostic: (diagnostic) => diagnostics.push(diagnostic),
    })
    const borrower = track(pool.acquire())
    expect(calls).toHaveLength(1)
    const closing = pool.close()
    expect(calls[0]?.signal.reason).toBeInstanceOf(ClosedError)
    await microtasks(5)
    expect(borrower.outcome).toBeInstanceOf(ClosedError)

    calls[0]?.reject(factoryError)
    await expect(closing).rejects.toBe(factoryError)
    expect(diagnostics).toHaveLength(1)
    const diagnostic = diagnostics[0]
    if (diagnostic?.type !== 'create.failed') throw new Error('Expected create diagnostic')
    expect(diagnostic.error).toBe(factoryError)
    expect(pool.quarantined).toBe(0)
    expect(pool.size).toBe(0)
  })

  it('reports unclaimed open-pool factory failures to onDiagnostic without quarantining their slot', async () => {
    const boom = new Error('factory exploded')
    const calls: (PromiseWithResolvers<number> & { readonly signal: AbortSignal })[] = []
    const diagnostics: ResourcePoolDiagnostic<number>[] = []
    const pool = new ResourcePool<number>({
      max: 1,
      create: ({ signal }) => {
        const call = { ...Promise.withResolvers<number>(), signal }
        calls.push(call)
        return call.promise
      },
      onDiagnostic: (diagnostic) => diagnostics.push(diagnostic),
    })
    const controller = new AbortController()
    const abandoned = pool.acquire({ signal: controller.signal })
    controller.abort('left')
    await expect(abandoned).rejects.toBe('left')
    calls[0]?.reject(boom)
    await microtasks(5)
    expect(diagnostics).toHaveLength(1)
    const diagnostic = diagnostics[0]
    if (diagnostic?.type !== 'create.failed') throw new Error('Expected create diagnostic')
    expect(diagnostic.error).toBe(boom)
    expect(pool.size).toBe(0)
    expect(pool.quarantined).toBe(0)
    expect(pool.usableCapacity).toBe(1)

    const second = new AbortController()
    const leftAgain = pool.acquire({ signal: second.signal })
    second.abort('gone')
    await expect(leftAgain).rejects.toBe('gone')
    calls[1]?.reject(second.signal.reason)
    await microtasks(5)
    expect(diagnostics).toHaveLength(1)
    await pool.close()
  })

  it('reports an abort error only if its creation had not been told to stop', async () => {
    const calls: PromiseWithResolvers<number>[] = []
    const diagnostics: ResourcePoolDiagnostic<number>[] = []
    const pool = new ResourcePool<number>({
      max: 1,
      create: () => {
        const call = Promise.withResolvers<number>()
        calls.push(call)
        return call.promise
      },
      onDiagnostic: (diagnostic) => diagnostics.push(diagnostic),
    })
    const controller = new AbortController()
    const stopped = track(pool.acquire({ signal: controller.signal }))
    controller.abort('left')
    calls[0]?.reject(new DOMException('Stopped', 'AbortError'))
    await microtasks(5)
    expect(stopped.outcome).toBe('left')
    expect(diagnostics).toEqual([])

    // The deadline passes unnoticed, so nothing tells this creation to stop before it fails.
    const { scope, expire } = lateScope()
    const overdue = track(pool.acquire({ scope }))
    let closing: Promise<unknown> | undefined
    scope.signal.addEventListener('abort', () => {
      closing = pool.close().catch((reason: unknown) => reason)
    })
    const error = new DOMException('Connection aborted', 'AbortError')
    expire()
    calls[1]?.reject(error)
    await microtasks(5)
    expect(overdue.outcome).toBeInstanceOf(DeadlineExceededError)
    expect(diagnostics).toEqual([{ type: 'create.failed', error }])
    expect(await closing).toBe(error)
  })

  it('rejects a close wait whose deadline expires while cleanup continues', async () => {
    const clock = createVirtualClock()
    const scope = createCancellationScope({
      deadline: Deadline.after(Duration.seconds(5), clock),
      time: clock,
    })
    const destroyDone = Promise.withResolvers<void>()
    const destroyed: number[] = []
    const pool = new ResourcePool<number>({
      max: 1,
      create: () => 1,
      destroy: (value) => {
        destroyed.push(value)
        return destroyDone.promise
      },
    })
    await pool.warmup(1)

    const timed = pool.close({ scope })
    clock.advanceBy(Duration.seconds(5))
    await expect(timed).rejects.toBeInstanceOf(DeadlineExceededError)
    expect(pool.closed).toBe(true)
    expect(destroyed).toEqual([1])
    destroyDone.resolve()
    await pool.close()
    expect(pool.size).toBe(0)
    scope.dispose()
  })

  it('stops spare warmup creations and drains their late results on close', async () => {
    const { pool, creations, destructions, destroyed } = controlledPool(3)
    const warming = pool.warmup(3)
    const warmingOutcome = warming.then(
      () => 'ok',
      (reason: unknown) => reason,
    )
    creations[0]?.resolve(10)
    await microtasks(5)
    expect(pool.idle).toBe(1)

    const closing = pool.close()
    expect(creations[1]?.signal.aborted).toBe(true)
    expect(creations[2]?.signal.aborted).toBe(true)
    expect(destroyed).toEqual([10])

    creations[1]?.resolve(11)
    const reason: unknown = creations[2]?.signal.reason
    creations[2]?.reject(reason)
    await microtasks(10)
    expect(destroyed).toEqual([10, 11])
    destructions.get(10)?.resolve()
    destructions.get(11)?.resolve()
    await expect(closing).resolves.toBeUndefined()
    await warmingOutcome
    expect(pool.size).toBe(0)
  })

  it('gives non-interrupted close waits the shutdown failure while one leaves early', async () => {
    const failure = new Error('close failed')
    const controller = new AbortController()
    const pool = new ResourcePool<number>({
      max: 1,
      create: () => 1,
      destroy: () => Promise.reject(failure),
    })
    await pool.warmup(1)
    const early = pool.close({ signal: controller.signal })
    const patient = pool.close()
    controller.abort('gone')
    await expect(early).rejects.toBe('gone')
    await expect(patient).rejects.toBe(failure)
    expect(pool.size).toBe(0)
  })

  it('reports shutdown failure records that reconcile cannot restore on a closed pool', async () => {
    const failure = new Error('close failed')
    let record: Parameters<ResourcePool<number>['reconcile']>[0] | undefined
    const pool = new ResourcePool<number>({
      max: 1,
      create: () => 1,
      destroy: () => Promise.reject(failure),
      onDiagnostic: (diagnostic) => {
        if (diagnostic.type === 'destruction.failed') record = diagnostic.failure
      },
    })
    await pool.warmup(1)
    await expect(pool.close()).rejects.toBe(failure)
    if (!record) throw new Error('Expected failure record in diagnostic')
    expect(record.error).toBe(failure)
    expect(pool.reconcile(record)).toBe(false)
    expect(pool.quarantined).toBe(0)
    expect(pool.size).toBe(0)
  })

  it('starts close reentrantly from destroy without nesting close passes', async () => {
    const closing: Promise<void>[] = []
    const destroyed: number[] = []
    let next = 0
    const pool: ResourcePool<number> = new ResourcePool<number>({
      max: 3,
      create: () => ++next,
      destroy: (value) => {
        destroyed.push(value)
        closing.push(pool.close())
      },
    })
    await pool.warmup(2)
    const first = pool.close()
    await first
    expect(pool.closed).toBe(true)
    expect(pool.size).toBe(0)
    expect(destroyed).toEqual([2, 1])
    for (const inner of closing) expect(inner).toBe(first)
    expect(pool.close()).toBe(first)
  })

  it('runs failure diagnostics and reconciled factories after release returns, even on a sync throw', async () => {
    const events: string[] = []
    let next = 0
    const pool: ResourcePool<number> = new ResourcePool<number>({
      max: 1,
      create: () => {
        next++
        events.push(`create ${next}`)
        return next
      },
      destroy: (value) => {
        events.push('destroy')
        if (value === 1) throw new Error('sync close throw')
      },
      onDiagnostic: (diagnostic) => {
        events.push('diagnostic')
        if (diagnostic.type === 'destruction.failed') pool.reconcile(diagnostic.failure)
      },
    })
    const lease = await pool.acquire()
    lease.invalidate()
    const waiting = pool.acquire()
    const releasing = lease.release()
    events.push('release-returned')
    expect(events).toEqual(['create 1', 'destroy', 'release-returned'])
    await releasing
    const nextLease = await waiting
    expect(nextLease.value).toBe(2)
    expect(events).toEqual(['create 1', 'destroy', 'release-returned', 'diagnostic', 'create 2'])
    await nextLease.release()
    await pool.close()
  })

  it('does not leak an unhandled shared rejection when every close call passes options', async () => {
    const failure = new Error('shutdown destroy failed')
    const destroyGate = Promise.withResolvers<void>()
    const pool = new ResourcePool<number>({
      max: 1,
      create: () => 1,
      destroy: () => destroyGate.promise.then(() => Promise.reject(failure)),
    })
    await pool.warmup(1)

    const pre = new AbortController()
    pre.abort('pre-interrupted')
    const preClose = pool.close({ signal: pre.signal })
    const interruptedController = new AbortController()
    const interrupted = pool.close({ signal: interruptedController.signal })
    const patient = pool.close({ signal: new AbortController().signal })

    interruptedController.abort('interrupted mid-drain')
    await expect(preClose).rejects.toBe('pre-interrupted')
    await expect(interrupted).rejects.toBe('interrupted mid-drain')
    destroyGate.resolve()
    await expect(patient).rejects.toBe(failure)
    // Give the host a macrotask turn to report any unhandled rejection from internal promises.
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 0)
    })
    expect(pool.size).toBe(0)
  })

  it('fails close for genuine failures of creations outstanding from warmup at close', async () => {
    const warmError = new Error('connect failed mid-handshake')
    const call = Promise.withResolvers<number>()
    let signal: AbortSignal | undefined
    const diagnostics: string[] = []
    const pool = new ResourcePool<number>({
      max: 1,
      create: (context) => {
        signal = context.signal
        return call.promise
      },
      onDiagnostic: (diagnostic) => {
        if (diagnostic.type === 'create.failed') diagnostics.push(diagnostic.type)
      },
    })
    const warming = pool.warmup(1)
    expect(signal).toBeDefined()
    const closing = pool.close()
    expect(signal?.aborted).toBe(true)

    call.reject(warmError)
    await expect(warming).rejects.toBe(warmError)
    await expect(closing).rejects.toBe(warmError)
    expect(diagnostics).toEqual(['create.failed'])
    expect(pool.size).toBe(0)
    expect(pool.quarantined).toBe(0)
  })

  it.each([0, 2])(
    'reports the warmup failures that warmup itself does not reject with when creation %i fails first',
    async (earliest) => {
      const errors = [0, 1, 2].map((index) => new Error(`failure ${index}`))
      const calls = errors.map(() => Promise.withResolvers<number>())
      const diagnostics: unknown[] = []
      let next = 0
      const pool = new ResourcePool<number>({
        max: 3,
        create: () => calls[next++]?.promise ?? 0,
        onDiagnostic: (diagnostic) => {
          if (diagnostic.type === 'create.failed') diagnostics.push(diagnostic.error)
        },
      })
      const warming = pool.warmup(3)
      const first = errors[earliest]
      const later = errors.filter((error) => error !== first)
      calls[earliest]?.reject(first)
      for (const [index, call] of calls.entries()) call.reject(errors[index])
      await expect(warming).rejects.toBe(first)
      await microtasks(5)
      expect(diagnostics).toEqual(later)
      expect(pool.size).toBe(0)
      await pool.close()
    },
  )
})
