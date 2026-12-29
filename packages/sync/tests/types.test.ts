import { expect, expectTypeOf, it } from 'vitest'
import type { CancellationScope } from '@resiliencejs/cancellation'
import { start, type ExecutionHandle } from '@resiliencejs/execution'
import {
  AsyncSignal,
  Barrier,
  BrokenBarrierError,
  ClosedError,
  CountdownLatch,
  Deferred,
  KeyedMutex,
  KeyedSemaphore,
  Mutex,
  ReadWriteLock,
  ResourcePool,
  type DestructionFailure,
  type ResourcePoolDiagnostic,
  type ResourcePoolOptions,
  Semaphore,
  Singleflight,
  withTaskGroup,
  type TaskGroup,
  type TaskGroupOptions,
  type TrackableHandle,
  type AcquireOptions,
  type AsyncSignalOptions,
  type CreateContext,
  type Lease,
  type FlightContext,
  type Permit,
  type WaitOptions,
} from '../src/index.js'

export function rejectedUsage(deferred: Deferred<string>): void {
  // @ts-expect-error a string slot does not accept a number
  deferred.resolve(1)
  // @ts-expect-error the promise is read-only
  deferred.promise = Promise.resolve('other')
  // @ts-expect-error the resolved flag is read-only
  deferred.resolved = true
  // @ts-expect-error resolve requires a value
  deferred.resolve()
  // @ts-expect-error a promise must resolve to the slot type
  deferred.resolve(Promise.resolve(1))
}

it('exposes a native promise, read-only state and boolean settlement results', () => {
  const deferred = new Deferred<number>()
  expect(deferred).toBeInstanceOf(Deferred)
  expect(deferred.promise).toBeInstanceOf(Promise)
  expectTypeOf(deferred.promise).toEqualTypeOf<Promise<number>>()
  expectTypeOf(deferred.resolved).toEqualTypeOf<boolean>()
  expectTypeOf<Deferred<number>['resolve']>()
    .parameter(0)
    .toEqualTypeOf<number | PromiseLike<number>>()
  expectTypeOf<Deferred<number>['resolve']>().returns.toEqualTypeOf<boolean>()
  expectTypeOf<Deferred<number>['reject']>().parameter(0).toEqualTypeOf<unknown>()
  expectTypeOf<Deferred<number>['reject']>().returns.toEqualTypeOf<boolean>()
  expectTypeOf(deferred).not.toHaveProperty('then')
})

it('allows a valueless resolution for a void slot and accepts a pending promise', () => {
  const empty = new Deferred<void>()
  const pending = new Deferred<string>()
  expect(empty.resolve()).toBe(true)
  expect(pending.resolve(Promise.resolve('value'))).toBe(true)
  expectTypeOf(empty.promise).toEqualTypeOf<Promise<void>>()
  expectTypeOf(pending.promise).toEqualTypeOf<Promise<string>>()
})

it('infers the slot type from the type argument', () => {
  const deferred = new Deferred<{ readonly value: number }>()
  expectTypeOf(deferred.promise).toEqualTypeOf<Promise<{ readonly value: number }>>()
  expectTypeOf<Deferred<{ readonly value: number }>['resolve']>()
    .parameter(0)
    .toEqualTypeOf<{ readonly value: number } | PromiseLike<{ readonly value: number }>>()
  expect(deferred.resolve({ value: 1 })).toBe(true)
})

export function rejectedWaits(ready: AsyncSignal, controller: AbortController): void {
  // @ts-expect-error pass the signal, not its controller
  void ready.wait({ signal: controller })
  // @ts-expect-error a signal belongs under a named option
  void ready.wait(controller.signal)
  // @ts-expect-error a scope is not an AbortSignal
  void ready.wait({ scope: controller.signal })
}

it('accepts a signal, a scope, both or neither as wait options', () => {
  using ready = new AsyncSignal()
  expect(ready).toBeInstanceOf(AsyncSignal)
  expectTypeOf<AsyncSignal['wait']>().parameter(0).toEqualTypeOf<WaitOptions | undefined>()
  expectTypeOf<AsyncSignal['wait']>().returns.toEqualTypeOf<Promise<void>>()
  expectTypeOf<WaitOptions['signal']>().toEqualTypeOf<AbortSignal | undefined>()
  expectTypeOf<WaitOptions['scope']>().toEqualTypeOf<CancellationScope | undefined>()
  expectTypeOf<{ signal: AbortSignal; scope: CancellationScope }>().toExtend<WaitOptions>()
  expectTypeOf<Record<never, never>>().toExtend<WaitOptions>()
  expectTypeOf(ready).toExtend<Disposable>()
})

export function rejectedSignalOptions(): void {
  // @ts-expect-error automatic reset is a named option
  new AsyncSignal(true)
  // @ts-expect-error automatic reset is on or off
  new AsyncSignal({ autoReset: 'always' })
}

it('accepts an optional automatic reset without changing the type of the signal', () => {
  expectTypeOf<ConstructorParameters<typeof AsyncSignal>[0]>().toEqualTypeOf<
    AsyncSignalOptions | undefined
  >()
  expectTypeOf<AsyncSignalOptions['autoReset']>().toEqualTypeOf<boolean | undefined>()
  const ready = new AsyncSignal({ autoReset: true })
  expectTypeOf(ready).toEqualTypeOf<AsyncSignal>()
  expect(ready).toBeInstanceOf(AsyncSignal)
})

it('narrows a closure through its guard', () => {
  const error: unknown = new ClosedError()
  if (!ClosedError.is(error)) throw new Error('Expected a closure')
  expectTypeOf(error).toEqualTypeOf<ClosedError>()
  expectTypeOf<ClosedError['code']>().toEqualTypeOf<'ERR_CLOSED'>()
})

export function rejectedAcquisitions(semaphore: Semaphore, controller: AbortController): void {
  // @ts-expect-error a signal belongs under a named option
  void semaphore.acquire(controller.signal)
  // @ts-expect-error the work comes first
  void semaphore.run({ signal: controller.signal }, () => 1)
  // @ts-expect-error an immediate acquisition cannot be interrupted
  semaphore.tryAcquire({ signal: controller.signal })
  // @ts-expect-error a weight belongs under a named option
  void semaphore.acquire(2)
  // @ts-expect-error capacity changes only through resize
  semaphore.capacity = 2
  // @ts-expect-error the pending count is read-only
  semaphore.pending = 0
}

it('infers the result of interruptible work', () => {
  const semaphore = new Semaphore(1)
  const waitOptions: WaitOptions = {}
  const options: AcquireOptions = { ...waitOptions, weight: 1 }
  expectTypeOf(semaphore.acquire(waitOptions)).toEqualTypeOf<Promise<Permit>>()
  expectTypeOf(semaphore.tryAcquire({ weight: 1 })).toEqualTypeOf<Permit | undefined>()
  expectTypeOf(semaphore.acquire(options)).toEqualTypeOf<Promise<Permit>>()
  expectTypeOf(semaphore.run(() => 1, options)).toEqualTypeOf<Promise<number>>()
  expectTypeOf(semaphore.run(() => Promise.resolve('a'), options)).toEqualTypeOf<Promise<string>>()
})

export function rejectedExclusion(mutex: Mutex, controller: AbortController): void {
  // @ts-expect-error a mutex has a single unit
  new Mutex(2)
  // @ts-expect-error a mutex has no weights
  void mutex.acquire({ weight: 1 })
  // @ts-expect-error a mutex has no weights
  void mutex.runExclusive(() => 1, { weight: 1 })
  // @ts-expect-error an immediate acquisition takes no options
  mutex.tryAcquire({ signal: controller.signal })
  // @ts-expect-error a signal belongs under a named option
  void mutex.acquire(controller.signal)
  // @ts-expect-error only close() closes a mutex
  mutex.closed = true
}

it('infers the result of exclusive work without exposing a capacity', () => {
  const mutex = new Mutex()
  const options: WaitOptions = {}
  expectTypeOf(mutex.acquire(options)).toEqualTypeOf<Promise<Permit>>()
  expectTypeOf(mutex.tryAcquire()).toEqualTypeOf<Permit | undefined>()
  expectTypeOf(mutex.runExclusive(() => 1, options)).toEqualTypeOf<Promise<number>>()
  expectTypeOf(mutex.runExclusive(() => Promise.resolve('a'))).toEqualTypeOf<Promise<string>>()
  expectTypeOf(mutex).not.toHaveProperty('resize')
  expectTypeOf(mutex).not.toHaveProperty('capacity')
})

export function rejectedModes(lock: ReadWriteLock, controller: AbortController): void {
  // @ts-expect-error a lock has no capacity
  new ReadWriteLock(2)
  // @ts-expect-error a lock has no weights
  void lock.acquireRead({ weight: 1 })
  // @ts-expect-error a lock has no weights
  void lock.write(() => 1, { weight: 1 })
  // @ts-expect-error an immediate acquisition takes no options
  lock.tryAcquireWrite({ signal: controller.signal })
  // @ts-expect-error a signal belongs under a named option
  void lock.acquireWrite(controller.signal)
  // @ts-expect-error only close() closes a lock
  lock.closed = true
}

it('infers the result of shared and exclusive work alike', () => {
  const lock = new ReadWriteLock()
  const options: WaitOptions = {}
  expectTypeOf(lock.read(() => 1, options)).toEqualTypeOf<Promise<number>>()
  expectTypeOf(lock.read(() => Promise.resolve('a'))).toEqualTypeOf<Promise<string>>()
  expectTypeOf(lock.acquireRead(options)).toEqualTypeOf<Promise<Permit>>()
  expectTypeOf(lock.tryAcquireRead()).toEqualTypeOf<Permit | undefined>()
  expectTypeOf<ReadWriteLock['write']>().toEqualTypeOf<ReadWriteLock['read']>()
  expectTypeOf<ReadWriteLock['acquireWrite']>().toEqualTypeOf<ReadWriteLock['acquireRead']>()
  expectTypeOf<ReadWriteLock['tryAcquireWrite']>().toEqualTypeOf<ReadWriteLock['tryAcquireRead']>()
})

export function rejectedKeys(mutex: KeyedMutex<string>, controller: AbortController): void {
  // @ts-expect-error every operation names its key
  mutex.tryAcquire()
  // @ts-expect-error a key has the type that the mutex was created for
  void mutex.acquire(1)
  // @ts-expect-error a mutex has no weights
  void mutex.acquire('a', { weight: 1 })
  // @ts-expect-error a signal belongs under a named option
  void mutex.runExclusive('a', () => 1, controller.signal)
  // @ts-expect-error an immediate acquisition takes no options
  mutex.tryAcquire('a', { signal: controller.signal })
  // @ts-expect-error only use changes the number of keys
  mutex.size = 0
}

it('infers the result of exclusive work for any type of key', () => {
  const mutex = new KeyedMutex<{ readonly id: number }>()
  const key = { id: 1 }
  const options: WaitOptions = {}
  expectTypeOf(mutex.runExclusive(key, () => 1, options)).toEqualTypeOf<Promise<number>>()
  expectTypeOf(mutex.runExclusive(key, () => Promise.resolve('a'))).toEqualTypeOf<Promise<string>>()
  expectTypeOf(mutex.acquire(key, options)).toEqualTypeOf<Promise<Permit>>()
  expectTypeOf(mutex.tryAcquire(key)).toEqualTypeOf<Permit | undefined>()
  expectTypeOf(mutex.size).toEqualTypeOf<number>()
})

export function rejectedTenants(
  semaphore: KeyedSemaphore<string>,
  controller: AbortController,
): void {
  // @ts-expect-error every key has the same capacity, which has no default
  new KeyedSemaphore<string>()
  // @ts-expect-error a key cannot have its own capacity
  semaphore.tryAcquire('a', { capacity: 2 })
  // @ts-expect-error every operation names its key
  void semaphore.acquire({ weight: 1 })
  // @ts-expect-error a weight belongs under a named option
  void semaphore.acquire('a', 2)
  // @ts-expect-error an immediate acquisition cannot be interrupted
  semaphore.tryAcquire('a', { signal: controller.signal })
  // @ts-expect-error the shared capacity is fixed
  semaphore.capacity = 2
}

it('infers the result of limited work and takes the options of a semaphore', () => {
  const semaphore = new KeyedSemaphore<{ readonly id: number }>(2)
  const key = { id: 1 }
  const options: AcquireOptions = { weight: 2 }
  expectTypeOf(semaphore.run(key, () => 1, options)).toEqualTypeOf<Promise<number>>()
  expectTypeOf(semaphore.run(key, () => Promise.resolve('a'))).toEqualTypeOf<Promise<string>>()
  expectTypeOf(semaphore.acquire(key)).toEqualTypeOf<Promise<Permit>>()
  expectTypeOf(semaphore.tryAcquire(key, { weight: 1 })).toEqualTypeOf<Permit | undefined>()
  expectTypeOf(semaphore.capacity).toEqualTypeOf<number>()
  expectTypeOf(semaphore.size).toEqualTypeOf<number>()
})

export function rejectedReports(latch: CountdownLatch, controller: AbortController): void {
  // @ts-expect-error a latch needs a count
  new CountdownLatch()
  // @ts-expect-error each call reports one completion
  latch.countDown(2)
  // @ts-expect-error the count changes only through reports
  latch.remaining = 0
  // @ts-expect-error a signal belongs under a named option
  void latch.wait(controller.signal)
}

it('waits for a latch as for a signal and tells whether each report counted', () => {
  using latch = new CountdownLatch(1)
  expect(latch).toBeInstanceOf(CountdownLatch)
  expectTypeOf<CountdownLatch['wait']>().toEqualTypeOf<AsyncSignal['wait']>()
  expectTypeOf(latch.countDown()).toEqualTypeOf<boolean>()
  expectTypeOf(latch.remaining).toEqualTypeOf<number>()
  expectTypeOf(latch).toExtend<Disposable>()
})

export function rejectedArrivals(barrier: Barrier, controller: AbortController): void {
  // @ts-expect-error a barrier needs a number of participants
  new Barrier()
  // @ts-expect-error only an interruption or a reset breaks a round
  barrier.broken = true
  // @ts-expect-error a signal belongs under a named option
  void barrier.arriveAndWait(controller.signal)
}

it('waits at a barrier as for a signal and narrows the error of a broken round', () => {
  using barrier = new Barrier(1)
  expect(barrier).toBeInstanceOf(Barrier)
  expectTypeOf<Barrier['arriveAndWait']>().toEqualTypeOf<AsyncSignal['wait']>()
  expectTypeOf(barrier.broken).toEqualTypeOf<boolean>()
  expectTypeOf(barrier).toExtend<Disposable>()
  const error: unknown = new BrokenBarrierError(undefined, { cause: 'stopped' })
  if (!BrokenBarrierError.is(error)) throw new Error('Expected a broken barrier')
  expectTypeOf(error).toEqualTypeOf<BrokenBarrierError>()
  expectTypeOf(error.cause).toEqualTypeOf<unknown>()
})

it('infers native promises for children and the scope result', async () => {
  const result = withTaskGroup((group) => {
    const count = group.spawn(() => 42)
    const label = group.spawn(() => Promise.resolve('ready'))
    expectTypeOf(count).toEqualTypeOf<Promise<number>>()
    expectTypeOf(label).toEqualTypeOf<Promise<string>>()
    return label
  })
  expectTypeOf(result).toEqualTypeOf<Promise<string>>()
  await result
  expectTypeOf<TaskGroup>().toExtend<AsyncDisposable>()
  expectTypeOf<TaskGroupOptions['failureMode']>().toEqualTypeOf<'cancel' | 'collect' | undefined>()
})

export function rejectedHandles(group: TaskGroup): void {
  // @ts-expect-error track needs a handle, and spawn takes a promise
  void group.track(() => Promise.resolve(1))
  // @ts-expect-error the factory must return its handle synchronously
  void group.track(async () => Promise.resolve(start(() => 1)))
  // @ts-expect-error the work must not start before the group has registered it
  void group.track(start(() => 1))
}

it('infers the success type of a tracked handle without naming the execution package', async () => {
  expectTypeOf<ExecutionHandle<Date>>().toExtend<TrackableHandle<Date>>()
  const result = withTaskGroup((group) => {
    const row = group.track(({ signal }) => start(() => Promise.resolve({ id: 1 }), { signal }))
    expectTypeOf(row).toEqualTypeOf<Promise<{ id: number }>>()
    const choice = group.track(() => start((): string | undefined => 'a'))
    expectTypeOf(choice).toEqualTypeOf<Promise<string | undefined>>()
    return row
  })
  expectTypeOf(result).toEqualTypeOf<Promise<{ id: number }>>()
  expect(await result).toEqual({ id: 1 })
})

export function rejectedBorrowing(pool: ResourcePool<string>, controller: AbortController): void {
  // @ts-expect-error a signal belongs under a named option
  void pool.acquire(controller.signal)
  // @ts-expect-error each acquisition takes one resource
  void pool.acquire({ weight: 1 })
  // @ts-expect-error the work comes first
  void pool.use({ signal: controller.signal }, () => 1)
  // @ts-expect-error only acquisitions change the number of waiting callers
  pool.pending = 0
  // @ts-expect-error only close() closes a pool
  pool.closed = true
}

export function rejectedCheck(): ResourcePoolOptions<string>['validate'] {
  // @ts-expect-error a check says whether the resource is healthy
  return () => 'healthy'
}

export function rejectedShutdownAndReconcile(pool: ResourcePool<string>): void {
  // @ts-expect-error quarantined count is read-only
  pool.quarantined = 0
  // @ts-expect-error usable capacity follows capacity and quarantine
  pool.usableCapacity = 1
  // @ts-expect-error reconcile takes a failure record, not an error reason
  pool.reconcile(new Error('no'))
  // @ts-expect-error close does not take a callback
  void pool.close(() => {})
}

it('types close, disposal, quarantine, reconciliation and diagnostics from the resource type', async () => {
  const pool = new ResourcePool({
    max: 2,
    create: () => ({ id: 1 }),
    onDiagnostic: (diagnostic) => {
      expectTypeOf(diagnostic).toEqualTypeOf<ResourcePoolDiagnostic<{ id: number }>>()
      if (diagnostic.type === 'destruction.failed') {
        expectTypeOf(diagnostic.failure).toEqualTypeOf<DestructionFailure<{ id: number }>>()
        expectTypeOf(diagnostic.failure.value.id).toEqualTypeOf<number>()
      } else if (diagnostic.type === 'create.failed') {
        expectTypeOf(diagnostic.error).toEqualTypeOf<unknown>()
      } else {
        expectTypeOf(diagnostic).toEqualTypeOf<never>()
      }
    },
  })
  expectTypeOf(pool.close()).toEqualTypeOf<Promise<void>>()
  expectTypeOf(pool.close({})).toEqualTypeOf<Promise<void>>()
  expectTypeOf<ResourcePool<{ id: number }>>().toExtend<AsyncDisposable>()
  expectTypeOf(pool.quarantined).toEqualTypeOf<number>()
  expectTypeOf(pool.usableCapacity).toEqualTypeOf<number>()
  expectTypeOf(pool.destructionFailures).toEqualTypeOf<
    readonly DestructionFailure<{ id: number }>[]
  >()
  const failure: DestructionFailure<{ id: number }> | undefined = pool.destructionFailures[0]
  if (failure) {
    expectTypeOf(pool.reconcile(failure)).toEqualTypeOf<boolean>()
    expectTypeOf(failure.error).toEqualTypeOf<unknown>()
  }
  await pool.close()
})

it('infers the resource of a pool from a factory that takes a signal or nothing', async () => {
  const options: WaitOptions = {}
  const pool = new ResourcePool({
    max: 1,
    create: (context) => {
      expectTypeOf(context).toEqualTypeOf<CreateContext>()
      expectTypeOf(context.signal).toEqualTypeOf<AbortSignal>()
      return Promise.resolve({ id: 1 })
    },
    validate: (resource) => {
      expectTypeOf(resource).toEqualTypeOf<{ id: number }>()
      return Promise.resolve(true)
    },
  })
  const plain = new ResourcePool({ max: 1, create: () => 'a' })
  expectTypeOf(pool).toEqualTypeOf<ResourcePool<{ id: number }>>()
  expectTypeOf(plain.acquire(options)).toEqualTypeOf<Promise<Lease<string>>>()
  expectTypeOf(pool.size).toEqualTypeOf<number>()
  const used = pool.use(({ id }) => Promise.resolve(id), options)
  expectTypeOf(used).toEqualTypeOf<Promise<number>>()
  expect(await used).toBe(1)
})

export function rejectedFlights(
  flights: Singleflight<string, number>,
  controller: AbortController,
): void {
  // @ts-expect-error every caller of a key expects the same type of result
  void flights.run('a', () => 'one')
  // @ts-expect-error the key has the type the flights were created with
  void flights.run(1, () => 1)
  // @ts-expect-error a signal belongs under a named option
  void flights.run('a', () => 1, controller.signal)
  // @ts-expect-error size is read-only
  flights.size = 0
  // @ts-expect-error pending is read-only
  flights.pending = 0
  // @ts-expect-error closed is read-only
  flights.closed = true
}

it('shares results of one type and gives the work a signal', async () => {
  const flights = new Singleflight<string, number>()
  const options: WaitOptions = {}
  const sync = flights.run('sync', () => 1, options)
  const shared = flights.run('async', (context) => {
    // It can only observe cancellation, because it shares its scope with every caller.
    expectTypeOf(context).toEqualTypeOf<{ readonly signal: AbortSignal }>()
    expectTypeOf(context).toEqualTypeOf<FlightContext>()
    expectTypeOf(context.signal).toEqualTypeOf<AbortSignal>()
    return Promise.resolve(1)
  })
  expectTypeOf(sync).toEqualTypeOf<Promise<number>>()
  expectTypeOf(shared).toEqualTypeOf<Promise<number>>()
  expectTypeOf(flights.size).toEqualTypeOf<number>()
  expectTypeOf(flights.pending).toEqualTypeOf<number>()
  expectTypeOf(flights.closed).toEqualTypeOf<boolean>()
  expectTypeOf<Singleflight<string, number>['close']>().returns.toEqualTypeOf<Promise<void>>()
  expectTypeOf(flights).toExtend<AsyncDisposable>()
  await Promise.all([sync, shared])
})
