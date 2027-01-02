// ES-only consumers can compose the public packages without host ambient types.
import {
  DrainController,
  Gate,
  Queue,
  QueueFullError,
  Shutdown,
  WaiterLimitError,
  WaitExpiredError,
  type AcceptedItem,
  type AdmissionOptions,
  type AdmissionResult,
  type DequeuedItem,
  type DequeueResult,
  type DiscardedItem,
  type DrainEvent,
  type DrainResult,
  type EnqueueOptions,
  type EnqueueResult,
  type GateEvent,
  type QueueCapacity,
  type QueueEvent,
  type QueueIterator,
  type QueueOrder,
  type QueueScheduler,
  type Registration,
  type ShutdownReport,
  type RejectionReason,
} from '@resiliencejs/admission'
import {
  classifyOutcome,
  compose,
  definePolicy,
  defineTransform,
  execute,
  operation,
  readOnly,
  rejected,
  RejectionError,
  start,
  success,
  type Classification,
  type ClassifiedOutcome,
  type ExecutionContext,
  type ExecutionHandle,
} from '@resiliencejs/execution'
import { createRecordingObserver } from '@resiliencejs/execution/testing'
import { createCancellationScope, withCancellationScope } from '@resiliencejs/cancellation'
import * as core from '@resiliencejs/core'
import { executeResult, type ExecutedResult } from '@resiliencejs/neverthrow'
import { fallback, timeout, type ExecutablePolicy } from '@resiliencejs/policies'
import * as list from '@resiliencejs/policies/next'
import {
  fixed,
  fullJitter,
  linear,
  systemRandom,
  type RandomSource,
  type Schedule,
} from '@resiliencejs/schedule'
import { createScriptedRandom, createSeededRandom } from '@resiliencejs/schedule/testing'
import {
  AsyncSignal,
  Barrier,
  BrokenBarrierError,
  Condition,
  ClosedError,
  CountdownLatch,
  withTaskGroup,
  Deferred,
  KeyedMutex,
  KeyedSemaphore,
  Mutex,
  Permit,
  ReadWriteLock,
  ResourcePool,
  type DestructionFailure,
  type Lease,
  type ResourcePoolDiagnostic,
  Semaphore,
  Singleflight,
  type AcquireOptions,
  type AsyncSignalOptions,
  type FlightContext,
  type SemaphoreOptions,
  type WaitOptions,
} from '@resiliencejs/sync'
import { ok, type Result } from 'neverthrow'
import { Deadline, Duration, WallClockInstant, type Clock } from '@resiliencejs/time'
import { createVirtualClock, ExecutionLimitError } from '@resiliencejs/time/testing'

export const attemptNumber: Promise<number> = execute(({ attempt }) => attempt.number)
export const executed: Promise<ClassifiedOutcome<string>> = compose().executeOutcome(() =>
  Promise.resolve('ok'),
)
export const rejectedClassification: Promise<Classification> = execute((context) => context).then(
  (context) =>
    classifyOutcome({
      outcome: rejected(new RejectionError('refused')),
      context,
      invoked: false,
    }),
)
// @ts-expect-error execution unwraps the promise and preserves the result type
export const wrongResult: Promise<number> = compose().execute(() => Promise.resolve('ok'))

type Equal<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false
const user = () => Promise.resolve({ name: 'Ada' })
type User = { name: string }
const deferred = new Deferred<User>()
export const deferredInstance: Deferred<User> = deferred
export const deferredPromise: Promise<User> = deferred.promise
export const deferredResolved: boolean = deferred.resolved
export const deferredResolveCommitted: boolean = deferred.resolve(user())
const adopted = new Deferred<User>()
export const adoptedCommitted: boolean = adopted.resolve(Promise.resolve(user()))
export const emptyDeferred: Deferred<void> = new Deferred<void>()
export const emptyResolveCommitted: boolean = emptyDeferred.resolve()
const changed = new Condition()
export const notified: Promise<void> = changed.wait()
export const satisfied: Promise<void> = changed.waitUntil(() => true, {
  scope: createCancellationScope(),
})
// @ts-expect-error predicates must return a synchronous boolean
void changed.waitUntil(() => Promise.resolve(true))
const online = new AsyncSignal()
const signalOptions: AsyncSignalOptions = { autoReset: true }
export const oneAtATime: AsyncSignal = new AsyncSignal(signalOptions)
const waitOptions: WaitOptions = { scope: createCancellationScope() }
export const waited: Promise<void> = online.wait(waitOptions)
export const closureOf = (error: unknown): ClosedError | undefined =>
  ClosedError.is(error) ? error : undefined
const passThrough = definePolicy({ name: 'pass through', wrap: (_context, next) => next() })
const nullable = defineTransform<User, User | null>({
  name: 'nullable',
  async wrap(_context, next) {
    const outcome = await next()
    return outcome.kind === 'failure' ? success(null) : outcome
  },
})
const recovering = compose(passThrough, compose(nullable, passThrough))
const twice = definePolicy({
  name: 'twice',
  requiresSemantics: true,
  async wrap(_, next) {
    const first = await next()
    return first.kind === 'success' ? next() : first
  },
})
const repeated = compose(recovering, compose(twice)).observe()
export const bound: Promise<User | null> = repeated.execute(operation(user, readOnly()))
export const explicit: ExecutionHandle<User | null> = repeated.start(user, {
  semantics: readOnly(),
})
// @ts-expect-error Nested repetition requires explicit semantics in the built declarations.
void repeated.executeOutcome(user)
const handle = start(user, { observers: [createRecordingObserver()] })
const recovered = recovering.executeOutcome(user)
const preserved = compose(passThrough, compose()).execute(user)
export const inferred: true[] = [true, true, true, true] satisfies [
  Equal<typeof handle, ExecutionHandle<User>>,
  Equal<typeof recovered, Promise<ClassifiedOutcome<User | null>>>,
  Equal<typeof preserved, Promise<User>>,
  // Without the optional disposable declarations, no resource type is accepted.
  Equal<Parameters<ExecutionContext['use']>[0], never>,
]

// Values from core and direct imports mix freely.
export const sharedTypes: true[] = [true, true, true, true] satisfies [
  Equal<core.Duration, Duration>,
  Equal<core.Deadline, Deadline>,
  Equal<core.Schedule<string>, Schedule<string>>,
  Equal<core.ExecutionContext, ExecutionContext>,
]
export const mixed: Promise<User | null> = core
  .compose(passThrough, recovering, core.definePolicy({ name: 'core', wrap: (_, next) => next() }))
  .execute(user)
const limited: core.ExecutablePolicy = timeout('2s', { instance: 'request' })
export const direct: Promise<User> = limited.execute(user)
export const directDeadline: Promise<User> = core.deadline(core.Deadline.never).execute(user)
export const limitedPipeline: Promise<User | null> = core
  .compose(core.deadline('10s'), core.timeout('5s'), recovering, limited)
  .execute(user)
// Core names the types of the values its callbacks and errors supply.
export type CoreNames = [
  core.AttemptInfo,
  core.OperationInfo,
  core.PolicyInfo,
  core.RepetitionDenialReason,
  core.RepetitionEligibility,
]

const guest = core.fallback(() => Promise.resolve({ guest: true }))
const widened = core.compose(core.fallback(null), passThrough, guest).executeOutcome(user)
const repeatedOrNull = core.compose(guest, twice).start(user, { semantics: readOnly() })
export const supplied: true[] = [true, true, true] satisfies [
  Equal<typeof guest, ExecutablePolicy<{ guest: boolean }>>,
  Equal<typeof widened, Promise<ClassifiedOutcome<User | { guest: boolean } | null>>>,
  Equal<typeof repeatedOrNull, ExecutionHandle<User | { guest: boolean }>>,
]
const chosen = core.when(() => true, { use: nullable, otherwise: guest })
const chosenResult = chosen.execute(user)
const chosenRepeat = core.when(({ operation: { name } }) => name === 'read', { use: twice })
const chosenBound = chosenRepeat.start(operation(user, readOnly()))
export const conditional: true[] = [true, true] satisfies [
  Equal<typeof chosenResult, Promise<User | { guest: boolean } | null>>,
  Equal<typeof chosenBound, ExecutionHandle<User>>,
]
// @ts-expect-error The selected branch can repeat, so semantics are required.
void chosenRepeat.execute(user)
export const selecting: core.Policy = definePolicy({
  name: 'selecting',
  wrap: (context, next) => next.through(context.operation.name === 'read' ? limited : passThrough),
})
// @ts-expect-error the transform reads a user, which null is not
core.compose(nullable, fallback(null))

export const sources: RandomSource[] = [
  systemRandom,
  createSeededRandom(1),
  createScriptedRandom([0]),
]
const budget = Duration.hours(1).add(Duration.minutes(30))
const time = createVirtualClock()
export const clock: Clock = time
const initial = Duration.seconds(1)
linear({ initial: '1s', increment: '1s', maximum: '1h 30m' }).driver({ time }).next('retry')
linear({ initial, increment: initial, maximum: budget }).driver({ time }).next('retry')
fullJitter().vary({ delay: initial, random: createSeededRandom(1) })
new ExecutionLimitError({ instant: time.monotonicNow(), executed: 1, pending: 1 })
const deadline = Deadline.after(budget, clock)
const parent = createCancellationScope({ deadline, time })
export const result: Promise<number> = withCancellationScope(() => 1, { parent })
const schedule = fixed('1s')
  .while<string>(({ input }) => input.length > 0)
  .resetWhen(({ input }) => input === 'success')
  .resetAfter('1h 30m')
  .intersect(fixed('2s'))
  .limit(3)
  .limitElapsed('1h 30m') satisfies Schedule<string>
schedule.driver({ time }).next('retry')
// @ts-expect-error the composed driver still requires string input
schedule.driver({ time }).next(42)
// @ts-expect-error a delay transformation must return a Duration
schedule.mapDelay((delay) => delay.nanoseconds)
time.advanceBy(budget)
parent.dispose()

// @ts-expect-error Temporal declarations are absent in an ES-only program
budget.toTemporal()
// @ts-expect-error Temporal declarations are absent in an ES-only program
WallClockInstant.fromTemporal({})
// @ts-expect-error only explicitly exported subpaths are accessible
export type PrivateModule = typeof import('@resiliencejs/time/dist/index.js')

const retrying = core.retry()
export const retried: Promise<User> = retrying.execute(core.operation(user, core.readOnly()))
export const retriedHandle: ExecutionHandle<User> = retrying.start(user, {
  semantics: core.idempotent(),
})
// @ts-expect-error Retry needs explicit semantics for ordinary work.
void retrying.execute(user)
// @ts-expect-error Outcome execution has the same requirement.
void retrying.executeOutcome(user)
// @ts-expect-error Nested composition and observation retain the requirement.
compose(nullable, compose(retrying)).observe().start(user)

export const mappedRetry: Promise<User> = core
  .retry({
    exhaustion({ outcome, attempts }, context) {
      return Promise.resolve(
        new Error(`${context.operation.name} ended with ${outcome.kind} after ${attempts} calls`),
      )
    },
  })
  .execute(core.operation(user, core.readOnly()))

const repeating = core.repeat({ times: 2, until: (value) => value === null, interval: '1s' })
export const repeatedUser: Promise<User> = repeating.execute(core.operation(user, core.readOnly()))
// @ts-expect-error Repeat needs explicit semantics for ordinary work.
void repeating.execute(user)
// @ts-expect-error An interval does not say when to stop.
core.repeat({ interval: '1s' })

const collectingUsers = core.repeat<User>({ times: 2, collect: true })
const collected = collectingUsers.execute(core.operation(user, core.readOnly()))
const collectedOrNull = core
  .compose(core.fallback(null), collectingUsers)
  .execute(({ attempt }) => ({ name: `user ${attempt.number}` }), { semantics: core.readOnly() })
const recentNumbers = core
  .repeat({ times: Infinity, collect: { limit: 2 } })
  .start(() => 1, { semantics: core.readOnly() })
export const collections: true[] = [true, true, true] satisfies [
  Equal<typeof collected, Promise<User[]>>,
  Equal<typeof collectedOrNull, Promise<User[] | null>>,
  Equal<typeof recentNumbers, ExecutionHandle<number[]>>,
]
// @ts-expect-error Collecting needs explicit semantics for ordinary work.
void collectingUsers.execute(user)
// @ts-expect-error Collecting every result needs a count.
core.repeat({ until: () => true, collect: true })

const polling = core.poll({ until: (value) => value !== null, maxObservations: 2 })
export const polledUser: Promise<User> = polling.execute(core.operation(user, core.readOnly()))
export const lastPolled = (error: unknown): unknown =>
  core.PollingExhaustedError.is(error) ? error.lastValue : undefined

const reduce = {
  initial: () => 0,
  step: (total: number, value: User) => Promise.resolve(total + value.name.length),
}
const counting = core.repeat({ times: 2, reduce })
const length = counting.execute(core.operation(user, core.readOnly()))
const lengthOrNull = core
  .compose(core.fallback(null), counting)
  .start(user, { semantics: core.readOnly() })
export const reductions: true[] = [true, true] satisfies [
  Equal<typeof length, Promise<number>>,
  Equal<typeof lengthOrNull, ExecutionHandle<number | null>>,
]
// @ts-expect-error Reduction needs explicit semantics for ordinary work.
void counting.execute(user)
// @ts-expect-error The reducer requires User results.
void counting.execute(() => 1, { semantics: core.readOnly() })
// @ts-expect-error A repeat cannot both collect and reduce.
core.repeat({ times: 2, collect: true, reduce })

const slots = new Semaphore(2)
export const acquired: Promise<Permit> = slots.acquire()
export const immediate: Permit | undefined = slots.tryAcquire()
const semaphoreOptions: SemaphoreOptions = { maxCapacity: 4 }
const acquireOptions: AcquireOptions = { weight: 2 }
export const adjustable: Semaphore = new Semaphore(0, semaphoreOptions)
adjustable.resize(2)
export const weighted: Permit | undefined = adjustable.tryAcquire({ weight: 2 })
const syncResult = slots.run(() => ({ name: 'Ada' }), acquireOptions)
const asyncResult = slots.run(user)
const inferredSync: Equal<typeof syncResult, Promise<User>> = true
const inferredAsync: Equal<typeof asyncResult, Promise<User>> = true
// @ts-expect-error Only a semaphore can construct a permit.
new Permit()
// @ts-expect-error Released state belongs to the permit.
if (immediate) immediate.released = true
export const inference: readonly [true, true] = [inferredSync, inferredAsync]

const updates = new Mutex()
export const exclusive: Promise<Permit> = updates.acquire(waitOptions)
export const exclusiveNow: Permit | undefined = updates.tryAcquire()
const exclusiveSync = updates.runExclusive(() => ({ name: 'Ada' }), waitOptions)
const exclusiveAsync = updates.runExclusive(user)
export const exclusiveInference: true[] = [true, true] satisfies [
  Equal<typeof exclusiveSync, Promise<User>>,
  Equal<typeof exclusiveAsync, Promise<User>>,
]

const latch = new CountdownLatch(1)
export const opened: Promise<void> = latch.wait(waitOptions)
export const reported: boolean = latch.countDown()

const accounts = new KeyedMutex<User>()
export const keyed: Promise<Permit> = accounts.acquire({ name: 'Ada' }, waitOptions)
export const keyedNow: Permit | undefined = accounts.tryAcquire({ name: 'Ada' })
const keyedUser = accounts.runExclusive({ name: 'Ada' }, user, waitOptions)
export const keyedInference: true = true satisfies Equal<typeof keyedUser, Promise<User>>

const tenants = new KeyedSemaphore<User>(2)
export const tenantPermit: Promise<Permit> = tenants.acquire({ name: 'Ada' }, acquireOptions)
export const tenantNow: Permit | undefined = tenants.tryAcquire({ name: 'Ada' }, { weight: 2 })
const tenantUser = tenants.run({ name: 'Ada' }, user, acquireOptions)
export const tenantInference: true = true satisfies Equal<typeof tenantUser, Promise<User>>

const lookups = new Singleflight<string, User>()
const sharedUser = lookups.run('ada', user, waitOptions)
const contextUser = lookups.run('ada', (_context: FlightContext) => ({ name: 'Ada' }))
export const flightInference: true[] = [true, true] satisfies [
  Equal<typeof sharedUser, Promise<User>>,
  Equal<typeof contextUser, Promise<User>>,
]
export const flightSize: number = lookups.size
export const flightPending: number = lookups.pending
export const flightClosed: boolean = lookups.closed
export const flightClosing: Promise<void> = lookups.close()

const barrier = new Barrier(2)
export const arrived: Promise<void> = barrier.arriveAndWait(waitOptions)
export const broken: boolean = barrier.broken
export const brokenCause = (error: unknown): unknown =>
  BrokenBarrierError.is(error) ? error.cause : undefined

const documents = new ReadWriteLock()
export const shared: Promise<Permit> = documents.acquireRead(waitOptions)
export const sharedNow: Permit | undefined = documents.tryAcquireRead()
const readUser = documents.read(user, waitOptions)
const writtenUser = documents.write(() => ({ name: 'Ada' }))
export const modeInference: true[] = [true, true] satisfies [
  Equal<typeof readUser, Promise<User>>,
  Equal<typeof writtenUser, Promise<User>>,
]

const plan = { plan: 'pro' }
const load = () => ok<typeof plan, 'busy'>(plan)
export const loaded: Promise<ExecutedResult<Result<typeof plan, 'busy'>, core.Pipeline<null>>> =
  executeResult(load, {
    pipeline: core.compose(fallback(null)),
    retryable: (error) => error === 'busy',
  })

const pool = new ResourcePool({ max: 1, create: () => ({ count: 0 }) })
const asyncPool = new ResourcePool({
  max: 1,
  create: () => Promise.resolve('item'),
  validate: (item) => item.length > 0,
})
const count = pool.use((item) => item.count, waitOptions)
const lengthResult = asyncPool.use((item, lease) =>
  Promise.resolve(item.length + lease.value.length),
)
export const poolInference: true[] = [true, true, true] satisfies [
  Equal<typeof count, Promise<number>>,
  Equal<typeof lengthResult, Promise<number>>,
  Equal<ReturnType<typeof asyncPool.acquire>, Promise<Lease<string>>>,
]

export const pooled: Promise<Lease<string>> = asyncPool.acquire(waitOptions)
export const occupied: number = asyncPool.size
// @ts-expect-error Capacity is read-only.
asyncPool.capacity = 2
export const poolClosed: Promise<void> = asyncPool.close()
export const poolClosingAgain: Promise<void> = asyncPool.close(waitOptions)
export const poolQuarantined: number = asyncPool.quarantined
export const poolUsableCapacity: number = asyncPool.usableCapacity
export const poolFailures: readonly DestructionFailure<string>[] = asyncPool.destructionFailures
export const poolReconciled: boolean = asyncPool.reconcile({
  error: new Error('closed independently'),
  value: 'item',
})
const diagPool = new ResourcePool({
  max: 1,
  create: () => ({ id: 1 }),
  onDiagnostic: (diagnostic: ResourcePoolDiagnostic<{ id: number }>) => {
    if (diagnostic.type === 'destruction.failed') {
      const failure: DestructionFailure<{ id: number }> = diagnostic.failure
      diagPool.reconcile(failure)
    }
  },
})
export const diagPoolClosing: Promise<void> = diagPool.close()

export const joined: Promise<number> = withTaskGroup((group) => {
  const sync: Promise<number> = group.spawn(() => 42)
  const asyncChild: Promise<string> = group.spawn(() => Promise.resolve('ready'))
  return asyncChild.then(() => sync)
})
export const tracked: Promise<number> = withTaskGroup((group) =>
  group.track(({ signal }) => compose().start(() => 42, { signal })),
)
export const collectedGroup: Promise<string> = withTaskGroup(
  (group) => group.spawn(() => 'ready'),
  {
    failureMode: 'collect',
  },
)

const events: QueueEvent[] = []
const discarded: (string | undefined)[] = []
const queue = new Queue<string | undefined>({
  onEvent: (event) => events.push(event),
  onDiscard: (value) => discarded.push(value),
})
export const enqueued: Promise<AcceptedItem | DiscardedItem> = queue.enqueue('a', waitOptions)
export const dequeued: Promise<DequeuedItem<string | undefined>> = queue.dequeue(waitOptions)
const limits: EnqueueOptions = { ...waitOptions, maxWait: '1s', item: { lifetime: '1m' } }
export const expiring: Promise<AcceptedItem | DiscardedItem> = queue.enqueue('a', limits)
export const ready: Promise<void> = queue.whenReady({ ...waitOptions, maxWait: '1s' })
export const waitExpired: boolean = WaitExpiredError.is(expiring)
// @ts-expect-error a deadline is an instant
queue.tryEnqueue('a', { item: { deadline: '1m' } })
export const takenNow: DequeueResult<string | undefined> = queue.tryDequeue()
// @ts-expect-error check for an item before reading its value
export const uncheckedValue: string | undefined = takenNow.value
export const bufferedCount: number = queue.snapshot().buffered
const capacity: QueueCapacity = { count: 2, weight: 8 }
const bounded = new Queue({
  capacity,
  weight: (value: string) => value.length,
  waiters: { producers: 1, consumers: 1 },
})
export const offered: EnqueueResult = bounded.tryEnqueue('a')
export const refused: boolean = WaiterLimitError.is(offered)
const rendezvous = new Queue<string>({ capacity: { count: 0 }, waiters: { producers: 1 } })
export const confirmed: Promise<AcceptedItem | DiscardedItem> = rendezvous.enqueue('a', waitOptions)
export const received: DequeueResult<string> = rendezvous.tryDequeue()
const evicting = new Queue<string>({
  capacity: { count: 1 },
  overflow: ({ incoming, buffered }) =>
    incoming.value === '' ? { kind: 'discard' } : { kind: 'evict', entries: buffered },
})
export const replaced: Promise<AcceptedItem | DiscardedItem> = evicting.enqueue('a', waitOptions)
const ordered = new Queue({
  order: {
    priority: (value: { readonly due: number; readonly urgent?: number }) => value.urgent,
    compare: (left, right) => left.due - right.due,
  },
})
export const earliest: DequeueResult<{ readonly due: number; readonly urgent?: number }> =
  ordered.tryDequeue()
const aging = new Queue({
  capacity: { count: 1 },
  order: { priority: (value: { readonly urgent?: number }) => value.urgent, ageByOneEvery: '1s' },
  overflow: 'evict-lowest',
})
export const oldest: DequeueResult<{ readonly urgent?: number }> = aging.tryDequeue()
const whenDueFirst: QueueScheduler<{ readonly due?: number }> = ({ eligible, now, closed }) => {
  const entry = eligible.find(({ value }) => value.due !== undefined)
  if (entry !== undefined) return { kind: 'select', entry }
  return closed ? { kind: 'wait' } : { kind: 'wake', at: now.add(Duration.seconds(1)) }
}
const scheduled = new Queue({ order: { schedule: whenDueFirst } })
export const whenDue: Promise<DequeuedItem<{ readonly due?: number }>> = scheduled.dequeue()
// @ts-expect-error a scheduler decides alone
export const both: QueueOrder<number> = { schedule: () => ({ kind: 'wait' }), priority: () => 0 }
// @ts-expect-error the order decides what the queue holds
ordered.tryEnqueue({ urgent: 1 })
export const refusedWhenFull: boolean = QueueFullError.is(replaced)
// @ts-expect-error the weight function decides what the queue holds
bounded.tryEnqueue(1)
const drainEvents: DrainEvent[] = []
const controller = new DrainController({ onEvent: (event) => drainEvents.push(event) })
const registered = controller.tryRegister()
export const registration: Registration | undefined =
  registered.kind === 'registered' ? registered.registration : undefined
export const drainResult: Promise<DrainResult> = controller.drain(waitOptions)
const shutdown = new Shutdown({
  grace: '10s',
  cancellationWait: '2s',
  stages: [{ jobs: { stop: () => controller.drain(), cancel: () => {} } }, { database: () => {} }],
})
// The names of its components need no mention where nobody asks for them.
export const anyShutdown: Shutdown = shutdown
export const shutdownReport: Promise<ShutdownReport<'jobs' | 'database'>> =
  shutdown.run(waitOptions)
const gateEvents: GateEvent[] = []
const gate = new Gate({
  concurrency: 2,
  maxWaiting: { count: 1, weight: 4 },
  onEvent: (event) => gateEvents.push(event),
})
const admissionOptions: AdmissionOptions = { ...waitOptions, weight: 2, maxWait: '1s' }
export const admission: Promise<AdmissionResult> = gate.acquire(admissionOptions)
const attempted = gate.tryAcquire({ weight: 2 })
export const admittedPermit: Permit | undefined =
  attempted.kind === 'admitted' ? attempted.permit : undefined
export const refusalReason: RejectionReason | undefined =
  attempted.kind === 'rejected' ? attempted.reason : undefined
// @ts-expect-error check that the request was admitted before reading its permit
export const uncheckedPermit: Permit = attempted.permit

export const iterator: QueueIterator<string | undefined> = queue.items(waitOptions)
export async function firstOf(values: Queue<string>): Promise<string | undefined> {
  for await (const value of values) return value
  return undefined
}
queue.close()
queue.dispose()

type Shared = 'Mutex' | 'Permit' | 'Semaphore' | 'Singleflight' | 'TaskGroup' | 'withTaskGroup'
export const sharedSynchronization: Equal<
  Pick<typeof core, Shared>,
  Pick<typeof import('@resiliencejs/sync'), Shared>
> = true

const limitedList = list.policy(
  list.timeout(() => Deadline.never.remaining()),
  list.custom(async (run, context) => {
    const key: object = context.operation
    const end = await run.start().stopped
    if (end.status === 'rejected' && !context.takeRetry()) context.preventRetry()
    return end.status === 'fulfilled' ? end.value : run.call(key)
  }),
  list.policy(list.timeout(Duration.seconds(1))),
  list.retry({
    retries: Infinity,
    delay: (error, attempt) => (error instanceof RangeError ? '1s' : `${attempt}s`),
    shouldRetry: (error) => !list.RejectedError.is(error),
  }),
  list.retry({ delay: linear({ initial: '1s', increment: '1s' }).jittered(fullJitter()) }),
  list.retry({ throws: list.allErrors({ keep: 2 }) }),
  list.retry({ throws: (soFar, error) => soFar ?? error }),
  list.retry({ throws: (all: unknown[] | undefined, error) => [...(all ?? []), error] }),
)
type Load = (id: string) => Promise<User>
/** Inline callbacks need no type arguments, whatever the list holds. */
export function inferFromCallbacks(): true[] {
  const findUser = limitedList.wrap((_context, _id: string) => user())
  const findNow = limitedList.run(async () => user())
  const checks: [
    Equal<Parameters<typeof findUser>, Parameters<Load>>,
    Equal<ReturnType<typeof findUser>, ReturnType<Load>>,
    Equal<ReturnType<typeof findUser.start>, list.StartedCall<User>>,
    Equal<typeof findNow, Promise<User>>,
  ] = [true, true, true, true]
  return checks
}

export function inferFallbackFromCallbacks(): true[] {
  const callbackChecks: true[] = []
  const recover = list.fallback((error, { signal }) => {
    const errorIsUnknown: Equal<typeof error, unknown> = true
    const hasSignal: Equal<typeof signal, list.WorkContext['signal']> = true
    callbackChecks.push(errorIsUnknown, hasSignal)
    return Promise.resolve('cached')
  })
  const nested = list.policy(
    list.timeout('1s'),
    list.policy(
      recover,
      list.fallback(() => null),
    ),
  )
  const wrapped = nested.wrap((_context, id: number) => ({ id }))
  const standalone = recover.run(() => 42)
  const combined = nested.run(async () => 42)
  const empty = list.policy().run(() => 42)
  type Loaded = { id: number }
  type LoadedOrFallback = Loaded | string | null
  const checks: [
    Equal<typeof standalone, Promise<number | string>>,
    Equal<typeof combined, Promise<number | string | null>>,
    Equal<typeof empty, Promise<number>>,
    Equal<typeof wrapped, list.WrappedFunction<[id: number], LoadedOrFallback>>,
    Equal<ReturnType<typeof wrapped.start>, list.StartedCall<LoadedOrFallback>>,
  ] = [true, true, true, true, true]
  return [...callbackChecks, ...checks]
}

export function pollWithInferredResult(): true {
  const polled = list.poll(
    async ({ signal }) => {
      const contextSignal: Equal<typeof signal, list.WorkContext['signal']> = true
      return { done: true, contextSignal }
    },
    {
      every: (job, checks) => {
        const callbackTypes: Equal<[typeof job.done, typeof checks], [boolean, number]> = true
        return callbackTypes ? '1s' : '2s'
      },
      until: (job) => job.done,
    },
  )
  const resultType: Equal<typeof polled, Promise<{ done: boolean; contextSignal: true }>> = true
  return resultType
}
