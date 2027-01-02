import {
  compose,
  definePolicy,
  execute,
  fallback,
  fixed,
  operation,
  readOnly,
  retry,
  start,
  timeout,
} from '@resiliencejs/core'
import { createCancellationScope } from '@resiliencejs/cancellation'
import {
  AsyncSignal,
  Barrier,
  Condition,
  CountdownLatch,
  Deferred,
  KeyedMutex,
  KeyedSemaphore,
  Mutex,
  ReadWriteLock,
  ResourcePool,
  Semaphore,
  Singleflight,
  withTaskGroup,
  type DestructionFailure,
  type WaitOptions,
} from '@resiliencejs/sync'
import {
  DrainController,
  Shutdown,
  Gate,
  Queue,
  type AdmissionOptions,
  type OverflowAction,
  type QueueOrder,
  type QueueWaitOptions,
  type ScheduleDecision,
} from '@resiliencejs/admission'
import * as list from '@resiliencejs/policies/next'
import { Mutex as AsyncMutex, Semaphore as AsyncMutexSemaphore } from 'async-mutex'
import asyncRetry from 'async-retry'
import { Sema } from 'async-sema'
import * as cockatiel from 'cockatiel'
import { Effect, Schedule } from 'effect'
import { backOff } from 'exponential-backoff'
import genericPool from 'generic-pool'
import CircuitBreaker from 'opossum'
import pMemoize from 'p-memoize'
import pRetry from 'p-retry'
import pTimeout from 'p-timeout'

type Run = () => Promise<string>

export interface Scenario {
  readonly description: string
  /** What every library must return, checked before it is measured. */
  readonly expected: string
  /** How many times one run must call the work, which shows that each library did the same job. */
  readonly calls: number
  /** Operations started together in one run. Results are divided by this. */
  readonly concurrency: number
  readonly libraries: Readonly<Record<string, Run>>
}

const VALUE = 'value'
const FALLBACK = 'fallback'
const MAX_ATTEMPTS = 3
const RETRIES = MAX_ATTEMPTS - 1
const TIMEOUT_MS = 10_000
const BACKOFF_MS = 1
// Shared, so that capturing a stack trace is not part of the measurement.
const error = new Error('unavailable')

let workCalls = 0

/** The number of times work has been called since the last reading. */
export function takeWorkCalls(): number {
  const calls = workCalls
  workCalls = 0
  return calls
}

function succeed(): Promise<string> {
  workCalls++
  return Promise.resolve(VALUE)
}

function succeedNow(): string {
  workCalls++
  return VALUE
}

/** Reads the signal as fetch would, since some libraries create it only on demand. */
function succeedWithSignal(signal?: AbortSignal): Promise<string> {
  workCalls++
  signal?.throwIfAborted()
  return Promise.resolve(VALUE)
}

function fail(): Promise<string> {
  workCalls++
  return Promise.reject(error)
}

function untilAborted(signal: AbortSignal): Promise<never> {
  workCalls++
  return new Promise((_, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), { once: true })
  })
}

/** Starts a fixed list of children together. The caller keeps no result of any of them. */
function fanOut(count: number): Scenario {
  const startAll = (): Promise<string>[] => Array.from({ length: count }, succeed)
  return {
    description: `Start ${count} asynchronous children together and wait for them all. The time is for the whole list.`,
    expected: VALUE,
    calls: count,
    concurrency: 1,
    libraries: {
      'Promise.all': async (): Promise<string> => {
        await Promise.all(startAll())
        return VALUE
      },
      'Promise.allSettled': async (): Promise<string> => {
        await Promise.allSettled(startAll())
        return VALUE
      },
      resilience: (): Promise<string> =>
        withTaskGroup((group) => {
          for (let i = 0; i < count; i++) void group.spawn(succeed)
          return VALUE
        }),
    },
  }
}

function messageOf(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause)
}

/** Work that succeeds on the last permitted attempt. */
function recovering(): Run {
  let attempts = 0
  return () => {
    workCalls++
    attempts++
    return attempts < MAX_ATTEMPTS ? Promise.reject(error) : Promise.resolve(VALUE)
  }
}

/** The first call ignores its time limit and succeeds once the second has started, which hangs. */
function succeedingLate(): Run {
  const first = Promise.withResolvers<string>()
  let attempts = 0
  return () => {
    workCalls++
    attempts++
    if (attempts === 1) return first.promise
    first.resolve(VALUE)
    return new Promise<never>(() => {})
  }
}

function sleep(milliseconds: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, milliseconds)
  })
}

async function handWrittenRetry(work: Run): Promise<string> {
  for (let call = 1; ; call++) {
    try {
      return await work()
    } catch (cause) {
      if (call === MAX_ATTEMPTS) throw cause
      await sleep(BACKOFF_MS)
    }
  }
}

async function handWrittenTimeout(work: (signal: AbortSignal) => Promise<string>): Promise<string> {
  const controller = new AbortController()
  let timer: NodeJS.Timeout | undefined
  const expiry = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort()
      reject(new Error('timed out'))
    }, TIMEOUT_MS)
  })
  try {
    return await Promise.race([work(controller.signal), expiry])
  } finally {
    clearTimeout(timer)
  }
}

const semantics = readOnly()
const resilienceRetry = retry({ maxAttempts: MAX_ATTEMPTS, schedule: fixed(`${BACKOFF_MS}ms`) })
const resilienceTimeout = timeout(`${TIMEOUT_MS}ms`)
const resilienceFallback = fallback(FALLBACK)
const resiliencePipeline = compose(resilienceFallback, resilienceRetry, resilienceTimeout)
const succeedOperation = operation(succeed, semantics)
function succeedInContext({ signal }: { signal: AbortSignal }): Promise<string> {
  return succeedWithSignal(signal)
}
const pipelineOperation = operation(succeedInContext, semantics)
const observed = { observers: [{ onEvent: (): void => {} }] }

// The ordered list that replaces the kernel.
const listDirect = list.policy()
const listFallback = list.fallback(() => FALLBACK)
const listTimeout = list.timeout(`${TIMEOUT_MS}ms`)
const listNested = list.policy(listTimeout, list.policy(listTimeout))
const listRetry = list.retry({ retries: RETRIES, delay: `${BACKOFF_MS}ms` })
const listAllErrors = list.retry({
  retries: RETRIES,
  delay: `${BACKOFF_MS}ms`,
  throws: list.allErrors(),
})
const listRetryTimeout = list.policy(listRetry, listTimeout)
const listPipeline = list.policy(listFallback, listRetryTimeout)
const listLate = list.policy(listRetry, list.timeout('1ms'))
const listStep = list.custom((run) => run())
const listWrapped = listTimeout.wrap(({ signal }) => succeedWithSignal(signal))
const listStarted = listDirect.wrap(succeed)
const nestedTimeouts = compose(resilienceTimeout, resilienceTimeout)
const retryTimeout = compose(resilienceRetry, resilienceTimeout)
const passThrough = compose(definePolicy({ name: 'pass through', wrap: (_context, run) => run() }))

const cockatielRetry = cockatiel.retry(cockatiel.handleAll, {
  // Cockatiel counts retries, not calls.
  maxAttempts: RETRIES,
  backoff: new cockatiel.ConstantBackoff(BACKOFF_MS),
})
// Aggressive rejects at expiry, as the other libraries do, instead of waiting for the work.
const cockatielTimeout = cockatiel.timeout(TIMEOUT_MS, cockatiel.TimeoutStrategy.Aggressive)
const cockatielFallback = cockatiel.fallback(cockatiel.handleAll, FALLBACK)
const cockatielPipeline = cockatiel.wrap(cockatielFallback, cockatielRetry, cockatielTimeout)

const pRetryOptions = { retries: RETRIES, minTimeout: BACKOFF_MS, factor: 1 }
const asyncRetryOptions = { ...pRetryOptions, randomize: false }
const backOffOptions = {
  numOfAttempts: MAX_ATTEMPTS,
  startingDelay: BACKOFF_MS,
  timeMultiple: 1,
}

type Attempt = Effect.Effect<string, unknown>

function attempt(work: (signal: AbortSignal) => Promise<string>): Attempt {
  return Effect.tryPromise({ try: (signal) => work(signal), catch: (cause) => cause })
}

/** Without a parameter, Effect does not create an AbortController. */
function attemptWithoutSignal(work: Run): Attempt {
  return Effect.tryPromise({ try: () => work(), catch: (cause) => cause })
}

const effectRetry = { times: RETRIES, schedule: Schedule.spaced(BACKOFF_MS) }
const effectRetrySuccess = attemptWithoutSignal(succeed).pipe(Effect.retry(effectRetry))
const effectTimeout = attempt(succeedWithSignal).pipe(Effect.timeout(TIMEOUT_MS))
const effectFallback = attemptWithoutSignal(fail).pipe(Effect.orElseSucceed(() => FALLBACK))
const effectPipeline = attempt(succeedWithSignal).pipe(
  Effect.timeout(TIMEOUT_MS),
  Effect.retry(effectRetry),
  Effect.orElseSucceed(() => FALLBACK),
)

// Opossum has no timeout on its own. This also pays for its circuit breaker and statistics.
const breaker = new CircuitBreaker(() => succeedWithSignal(), { timeout: TIMEOUT_MS })

/** The least code that remembers readiness: one shared promise, replaced on reset. */
class HandWrittenSignal {
  #ready = Promise.withResolvers<void>()

  set(): void {
    this.#ready.resolve()
  }

  reset(): void {
    this.#ready = Promise.withResolvers()
  }

  wait(): Promise<void> {
    return this.#ready.promise
  }
}

/** Follows an abort signal directly for one wait. */
async function handWrittenInterruptible(wait: Promise<void>, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted()
  const interruption = Promise.withResolvers<never>()
  const stop = (): void => interruption.reject(signal.reason)
  signal.addEventListener('abort', stop, { once: true })
  try {
    await Promise.race([wait, interruption.promise])
  } finally {
    signal.removeEventListener('abort', stop)
  }
}

/** The least code that wakes one waiter per set: a list of resolvers. */
class HandWrittenAutoResetSignal {
  readonly #waiters: (() => void)[] = []
  #ready = false

  set(): void {
    const resolve = this.#waiters.shift()
    if (resolve === undefined) this.#ready = true
    else resolve()
  }

  wait(): Promise<void> {
    if (this.#ready) {
      this.#ready = false
      return Promise.resolve()
    }
    const { promise, resolve } = Promise.withResolvers<void>()
    this.#waiters.push(resolve)
    return promise
  }
}

/** Waits, then sets once every operation of the batch is waiting. */
async function handOff(ready: Pick<Settable, 'set'>, wait: Promise<void>): Promise<string> {
  workCalls++
  queueMicrotask(() => ready.set())
  await wait
  return VALUE
}

interface Settable {
  set(): void
  reset(): void
}

/** Starts a wait on an unset signal, then sets it. */
async function wake(ready: Settable, wait: () => Promise<void>): Promise<string> {
  workCalls++
  ready.reset()
  const pending = wait()
  ready.set()
  await pending
  return VALUE
}

async function passSet(wait: () => Promise<void>): Promise<string> {
  workCalls++
  await wait()
  return VALUE
}

const { signal: liveSignal } = new AbortController()
const liveScope = createCancellationScope()
const handWrittenSet = new HandWrittenSignal()
handWrittenSet.set()
const resilienceSet = new AsyncSignal()
resilienceSet.set()
const handWrittenSignal = new HandWrittenSignal()
const resilienceSignal = new AsyncSignal()

const handWrittenAutoReset = new HandWrittenAutoResetSignal()
const resilienceAutoReset = new AsyncSignal({ autoReset: true })
const autoResetLibraries: Scenario['libraries'] = {
  'hand-written': () => handOff(handWrittenAutoReset, handWrittenAutoReset.wait()),
  resilience: () => handOff(resilienceAutoReset, resilienceAutoReset.wait()),
  'resilience (scope)': () =>
    handOff(resilienceAutoReset, resilienceAutoReset.wait({ scope: liveScope })),
}

/** The least code that passes values on: a list of values and a list of resolvers. */
class HandWrittenValueQueue {
  readonly #values: string[] = []
  readonly #consumers: ((value: string) => void)[] = []

  enqueue(value: string): void {
    const resolve = this.#consumers.shift()
    if (resolve === undefined) this.#values.push(value)
    else resolve(value)
  }

  dequeue(): Promise<string> {
    const value = this.#values.shift()
    if (value !== undefined) return Promise.resolve(value)
    return new Promise((resolve) => {
      this.#consumers.push(resolve)
    })
  }
}

const handWrittenValueQueue = new HandWrittenValueQueue()
const resilienceQueue = new Queue<string>()
const boundedQueue = new Queue<string>({
  capacity: { count: 16, weight: 64 },
  weight: (): number => 4,
})
const rendezvousQueue = new Queue<string>({ capacity: { count: 0 }, waiters: { producers: 1 } })
const evictingQueue = new Queue<string>({ capacity: { count: 1 }, overflow: 'evict-oldest' })
const customEvictingQueue = new Queue<string>({
  capacity: { count: 1 },
  overflow: ({ buffered }): OverflowAction<string> => ({ kind: 'evict', entries: buffered }),
})
let urgency = 0
/** Every value displaces the one before. */
const displacingQueue = new Queue<string>({
  capacity: { count: 1 },
  order: { priority: (): number => ++urgency },
  overflow: 'evict-lowest',
})
/** Every value is selected at once. */
const scheduledQueue = new Queue<string>({
  order: {
    schedule: ({ eligible: [entry] }): ScheduleDecision<string> =>
      entry === undefined ? { kind: 'wait' } : { kind: 'select', entry },
  },
})
const observedQueue = new Queue<string>({ onEvent: (): void => {} })

async function valueOf(delivery: Promise<{ readonly value: string }>): Promise<string> {
  return (await delivery).value
}

/** Passes one value through a queue, starting with either side. */
function passValue(options?: QueueWaitOptions, queue = resilienceQueue): Record<Side, Run> {
  return {
    producer: (): Promise<string> => {
      workCalls++
      queue.tryEnqueue(VALUE)
      return valueOf(queue.dequeue(options))
    },
    consumer: (): Promise<string> => {
      workCalls++
      const delivery = valueOf(queue.dequeue(options))
      queue.tryEnqueue(VALUE)
      return delivery
    },
  }
}

type Side = 'producer' | 'consumer'

const handWrittenPass: Record<Side, Run> = {
  producer: (): Promise<string> => {
    workCalls++
    handWrittenValueQueue.enqueue(VALUE)
    return handWrittenValueQueue.dequeue()
  },
  consumer: (): Promise<string> => {
    workCalls++
    const delivery = handWrittenValueQueue.dequeue()
    handWrittenValueQueue.enqueue(VALUE)
    return delivery
  },
}

const queueLibraries = (first: Side): Scenario['libraries'] => ({
  'hand-written': handWrittenPass[first],
  resilience: passValue()[first],
  'resilience (bounded)': passValue(undefined, boundedQueue)[first],
  'resilience (observed)': passValue(undefined, observedQueue)[first],
  'resilience (signal)': passValue({ signal: liveSignal })[first],
  'resilience (scope)': passValue({ scope: liveScope })[first],
})

/** Hands over one value from a producer that already waits. */
function handOver(options?: WaitOptions): Run {
  return async (): Promise<string> => {
    workCalls++
    const accepted = rendezvousQueue.enqueue(VALUE, options)
    const value = await valueOf(rendezvousQueue.dequeue(options))
    await accepted
    return value
  }
}

/** Replaces the value of a queue that stays full. */
function replaceValue(queue: Queue<string>): Run {
  queue.tryEnqueue(VALUE)
  return async (): Promise<string> => {
    workCalls++
    const { kind } = await queue.enqueue(VALUE)
    return kind === 'accepted' ? VALUE : kind
  }
}

/** Runs the work once the gate admits it. */
function passGate(gate: Gate, options?: AdmissionOptions): Run {
  return async (): Promise<string> => {
    const result = await gate.acquire(options)
    if (result.kind === 'rejected') return result.reason.kind
    try {
      return await succeed()
    } finally {
      result.permit.release()
    }
  }
}

/** Runs the work under a permit of the semaphore that the caller releases itself. */
function passSemaphore(semaphore: Semaphore, options?: WaitOptions): Run {
  return async (): Promise<string> => {
    const permit = await semaphore.acquire(options)
    try {
      return await succeed()
    } finally {
      permit.release()
    }
  }
}

/** Asks a gate without capacity left, which refuses at once. */
function askBusyGate(onEvent?: () => void): Run {
  const gate = new Gate({ concurrency: 1, onEvent })
  gate.tryAcquire()
  return (): Promise<string> => {
    workCalls++
    return Promise.resolve(gate.tryAcquire().kind)
  }
}

/** Adds one participant to a controller that always has another, and releases it. */
function participate(controller: DrainController): Run {
  controller.tryRegister()
  return (): Promise<string> => {
    workCalls++
    const result = controller.tryRegister()
    if (result.kind !== 'registered') return Promise.resolve(result.kind)
    result.registration.release()
    return Promise.resolve(VALUE)
  }
}

/** Drains the only participant of a controller and resumes it. */
function drainOnce(options?: WaitOptions): Run {
  const controller = new DrainController()
  return async (): Promise<string> => {
    workCalls++
    const result = controller.tryRegister()
    const drained = controller.drain(options)
    if (result.kind === 'registered') result.registration.release()
    const { kind } = await drained
    controller.resume()
    return kind === 'drained' ? VALUE : kind
  }
}

/** Stops two stages of two components each, which finish in a later microtask. */
function shutDown(onEvent?: () => void): Run {
  const stop = (): Promise<void> => Promise.resolve()
  return async (): Promise<string> => {
    workCalls++
    const shutdown = new Shutdown({
      grace: '10s',
      cancellationWait: '2s',
      stages: [
        { server: stop, jobs: stop },
        { database: stop, cache: stop },
      ],
      onEvent,
    })
    const { kind } = await shutdown.run()
    return kind === 'complete' ? VALUE : kind
  }
}

const ITERATED = 1_000

async function iterate(values: AsyncIterable<string>): Promise<string> {
  let last = ''
  for await (const value of values) {
    workCalls++
    last = value
  }
  return last
}

/** The cheapest iterator that `for await` accepts, over a filled array. */
function handWrittenIterable(): AsyncIterable<string> {
  const values = Array.from({ length: ITERATED }, () => VALUE)
  let index = 0
  const next = (): Promise<IteratorResult<string, undefined>> => {
    const value = values[index++]
    return Promise.resolve(
      value === undefined ? { done: true, value: undefined } : { done: false, value },
    )
  }
  return { [Symbol.asyncIterator]: () => ({ next }) }
}

function filledQueue(): Queue<string> {
  const queue = new Queue<string>()
  for (let i = 0; i < ITERATED; i++) queue.tryEnqueue(VALUE)
  queue.close()
  return queue
}

interface Ranked {
  readonly value: string
  readonly rank: number
}

const rankedValues = Array.from({ length: ITERATED }, (_, index): Ranked => ({
  value: VALUE,
  rank: (index * 7) % 10,
}))
const priority = ({ rank }: Ranked): number => rank

function drainRanked(order?: QueueOrder<Ranked>): Promise<string> {
  const queue = new Queue<Ranked>({ order })
  for (const each of rankedValues) queue.tryEnqueue(each)
  let last = ''
  for (let next = queue.tryDequeue(); next.kind === 'item'; next = queue.tryDequeue()) {
    workCalls++
    last = next.value.value
  }
  return Promise.resolve(last)
}

/** Enqueues values that expire, and takes each of them in time. */
function drainExpiring(lifetimeOf: (each: Ranked) => string): Promise<string> {
  const queue = new Queue<Ranked>()
  for (const each of rankedValues) queue.tryEnqueue(each, { item: { lifetime: lifetimeOf(each) } })
  let last = ''
  for (let next = queue.tryDequeue(); next.kind === 'item'; next = queue.tryDequeue()) {
    workCalls++
    last = next.value.value
  }
  return Promise.resolve(last)
}

/** Passes values through a full queue that uses most features at once. Half of them are delivered and the rest evicted. */
async function passComposed(onEvent?: () => void): Promise<string> {
  const queue = new Queue<Ranked>({
    capacity: { count: 4 },
    order: { fairBy: ({ rank }): number => rank % 3, priority, ageByOneEvery: '1s' },
    overflow: ({ buffered }): OverflowAction<Ranked> => ({ kind: 'evict', entries: buffered }),
    waiters: { producers: 0 },
    watermarks: { count: { high: 4, low: 1 } },
    onEvent,
  })
  let last = ''
  for (const [index, each] of rankedValues.entries()) {
    workCalls++
    await queue.enqueue(each, { item: { lifetime: '1m' } })
    if (index % 2 === 0) last = (await queue.dequeue()).value.value
  }
  queue.dispose()
  return last
}

const markedQueue = new Queue<string>({ watermarks: { count: { high: 4, low: 1 } } })

/** Fills a queue to its high mark and empties it, with callers that wait until it is ready again. */
async function crossMarks(options?: WaitOptions): Promise<string> {
  let last = ''
  for (let round = 0; round < ITERATED / 4; round++) {
    for (let index = 0; index < 4; index++) markedQueue.tryEnqueue(VALUE)
    const ready = markedQueue.whenReady(options)
    for (
      let next = markedQueue.tryDequeue();
      next.kind === 'item';
      next = markedQueue.tryDequeue()
    ) {
      workCalls++
      last = next.value
    }
    await ready
  }
  return last
}

/** The least code that makes producers wait: one place, and a list of values with their resolvers. */
class HandWrittenFullQueue {
  #held: string | undefined
  readonly #producers: { readonly value: string; readonly accept: () => void }[] = []

  enqueue(value: string): Promise<void> {
    if (this.#held === undefined) {
      this.#held = value
      return Promise.resolve()
    }
    return new Promise((accept) => {
      this.#producers.push({ value, accept })
    })
  }

  take(): string | undefined {
    const value = this.#held
    const next = this.#producers.shift()
    this.#held = next?.value
    next?.accept()
    return value
  }
}

interface FullQueue {
  enqueue(value: string): Promise<unknown>
  take(): string | undefined
}

function fullQueue(options?: WaitOptions): FullQueue {
  const queue = new Queue<string>({ capacity: { count: 1 }, waiters: { producers: ITERATED } })
  return {
    enqueue: (value): Promise<unknown> => queue.enqueue(value, options),
    take: (): string | undefined => {
      const result = queue.tryDequeue()
      return result.kind === 'item' ? result.value : undefined
    },
  }
}

/** Lets every producer but the first wait, then makes room for them one at a time. */
function pushThrough(queue: FullQueue): Run {
  return async (): Promise<string> => {
    const producers = Array.from({ length: ITERATED }, (): Promise<unknown> => queue.enqueue(VALUE))
    let last = ''
    for (let value = queue.take(); value !== undefined; value = queue.take()) {
      workCalls++
      last = value
    }
    await Promise.all(producers)
    return last
  }
}

function conditionWake(blocked: number): Record<string, Run> {
  const condition = new Condition()
  const pending: { predicate?: () => boolean; resolve: () => void }[] = []
  const unavailable = (): boolean => false
  for (let i = 0; i < blocked; i++) {
    void condition.waitUntil(unavailable)
    pending.push({ predicate: unavailable, resolve: Promise.withResolvers<void>().resolve })
  }
  return {
    'hand-written': async (): Promise<string> => {
      workCalls++
      const { promise, resolve } = Promise.withResolvers<void>()
      pending.push({ resolve })
      const index = pending.findIndex((wait) => wait.predicate?.() ?? true)
      pending.splice(index, 1)[0]?.resolve()
      await promise
      return VALUE
    },
    resilience: async (): Promise<string> => {
      workCalls++
      const wait = condition.wait()
      condition.notifyOne()
      await wait
      return VALUE
    },
  }
}

/** The least code that opens after a number of reports. Waiters share one promise, so none can leave. */
class HandWrittenLatch {
  readonly #opened = Promise.withResolvers<void>()
  #remaining: number

  constructor(count: number) {
    this.#remaining = count
  }

  countDown(): void {
    this.#remaining--
    if (this.#remaining === 0) this.#opened.resolve()
  }

  wait(): Promise<void> {
    return this.#opened.promise
  }
}

type Latch = Pick<CountdownLatch, 'wait'> & { countDown(): void }

/** Creates a latch, waits for it and makes both of its reports. */
async function openLatch(latch: Latch, options?: WaitOptions): Promise<string> {
  workCalls++
  const opened = latch.wait(options)
  latch.countDown()
  latch.countDown()
  await opened
  return VALUE
}

/** Lets every caller of a batch wait for one latch, then opens it with a single report. */
function shareLatch(create: () => Latch, options?: WaitOptions): Run {
  let latch: Latch | undefined
  return async () => {
    workCalls++
    if (latch === undefined) {
      const created = create()
      latch = created
      queueMicrotask(() => {
        latch = undefined
        created.countDown()
      })
    }
    await latch.wait(options)
    return VALUE
  }
}

/** The least code that releases a round and starts the next. Participants share one promise, so none can leave. */
class HandWrittenBarrier {
  readonly #participants: number
  #arrived = 0
  #round = Promise.withResolvers<void>()

  constructor(participants: number) {
    this.#participants = participants
  }

  arriveAndWait(): Promise<void> {
    const { promise, resolve } = this.#round
    this.#arrived++
    if (this.#arrived === this.#participants) {
      this.#arrived = 0
      this.#round = Promise.withResolvers()
      resolve()
    }
    return promise
  }
}

type Meeting = Pick<Barrier, 'arriveAndWait'>

/** Completes one round of two participants. */
function meet(barrier: Meeting, options?: WaitOptions): Run {
  return async () => {
    workCalls++
    const early = barrier.arriveAndWait(options)
    await barrier.arriveAndWait(options)
    await early
    return VALUE
  }
}

/** Lets every caller of a batch arrive in one round. A smaller batch is made up to a full round. */
function shareBarrier(create: (participants: number) => Meeting, options?: WaitOptions): Run {
  const participants = 1_000
  const barrier = create(participants)
  let arrived = 0
  return async () => {
    workCalls++
    if (arrived === 0) {
      queueMicrotask(() => {
        for (; arrived < participants; arrived++) void barrier.arriveAndWait()
        arrived = 0
      })
    }
    arrived++
    await barrier.arriveAndWait(options)
    return VALUE
  }
}

const slot = new Semaphore(1)
const contendedSlot = new Semaphore(1)
let busy = false
const settled = Promise.resolve()

/** The least code that hands one slot over in arrival order. */
class HandWrittenQueue {
  #busy = false
  readonly #waiting: (() => void)[] = []

  async run(work: Run): Promise<string> {
    if (this.#busy) {
      const { promise, resolve } = Promise.withResolvers<void>()
      this.#waiting.push(resolve)
      await promise
    }
    this.#busy = true
    try {
      return await work()
    } finally {
      const next = this.#waiting.shift()
      if (next === undefined) this.#busy = false
      else next()
    }
  }
}

const handWrittenQueue = new HandWrittenQueue()

/** The least code that shares weighted capacity in arrival order. */
class HandWrittenWeightedQueue {
  #free: number
  readonly #waiting: { readonly weight: number; readonly start: () => void }[] = []

  constructor(capacity: number) {
    this.#free = capacity
  }

  get free(): number {
    return this.#free
  }

  take(weight: number): boolean {
    if (this.#waiting.length > 0 || weight > this.#free) return false
    this.#free -= weight
    return true
  }

  wait(weight: number): Promise<void> {
    const { promise, resolve } = Promise.withResolvers<void>()
    this.#waiting.push({ weight, start: resolve })
    return promise
  }

  async run(work: Run, weight: number): Promise<string> {
    if (!this.take(weight)) await this.wait(weight)
    try {
      return await work()
    } finally {
      this.add(weight)
    }
  }

  /** Returns capacity, or changes it. A negative amount can overcommit. */
  add(amount: number): void {
    this.#free += amount
    for (let next = this.#waiting[0]; next && next.weight <= this.#free; next = this.#waiting[0]) {
      this.#waiting.shift()
      this.#free -= next.weight
      next.start()
    }
  }
}

const handWrittenWeighted = new HandWrittenWeightedQueue(4)
const handWrittenResized = new HandWrittenWeightedQueue(1)
const weightedSlots = new Semaphore(4)
const resizedSlots = new Semaphore(1, { maxCapacity: 2 })
const asyncMutexSlot = new AsyncMutexSemaphore(1)
const asyncMutexWeighted = new AsyncMutexSemaphore(4)
const asyncSemaSlot = new Sema(1)

async function runWithSema(work: Run): Promise<string> {
  await asyncSemaSlot.acquire()
  try {
    return await work()
  } finally {
    asyncSemaSlot.release()
  }
}

const mutex = new Mutex()
const asyncMutex = new AsyncMutex()

interface PooledResource {
  readonly run: Run
}

/** The least code that lends one resource in arrival order. A caller cannot leave its queue. */
class HandWrittenResources {
  readonly #idle: PooledResource[] = [{ run: succeed }]
  readonly #waiting: ((resource: PooledResource) => void)[] = []

  async use(work: (resource: PooledResource) => Promise<string>): Promise<string> {
    let resource = this.#idle.pop()
    if (!resource) {
      const { promise, resolve } = Promise.withResolvers<PooledResource>()
      this.#waiting.push(resolve)
      resource = await promise
    }
    try {
      return await work(resource)
    } finally {
      const next = this.#waiting.shift()
      if (next) next(resource)
      else this.#idle.push(resource)
    }
  }
}

function createResource(): Promise<PooledResource> {
  return Promise.resolve({ run: succeed })
}

const factory = { create: createResource, destroy: (): Promise<void> => Promise.resolve() }
const generic = genericPool.createPool(factory, { max: 1 })
const genericValidating = genericPool.createPool(
  { ...factory, validate: () => Promise.resolve(true) },
  { max: 1, testOnBorrow: true },
)
// generic-pool checks fresh resources too. Only fail candidates borrowed before.
const genericReplacing = genericPool.createPool(
  {
    ...factory,
    create: () => Promise.resolve({ run: succeed, fresh: true }),
    validate(resource) {
      const healthy = resource.fresh
      resource.fresh = false
      return Promise.resolve(healthy)
    },
  },
  { max: 1, testOnBorrow: true },
)

const discardingPool = new ResourcePool({ max: 1, create: createResource })

/** Borrows from a pool that is always empty, because every borrower discards its resource. */
function useOnce(
  work: (resource: PooledResource) => Promise<string>,
  options?: WaitOptions,
): Promise<string> {
  return discardingPool.use((resource, lease) => {
    lease.invalidate()
    return work(resource)
  }, options)
}

const resourcePool = new ResourcePool({ max: 1, create: (): { run: Run } => ({ run: succeed }) })
const validatingPool = new ResourcePool({
  max: 1,
  create: createResource,
  validate: (): Promise<boolean> => Promise.resolve(true),
})
const replacingPool = new ResourcePool({
  max: 1,
  create: createResource,
  validate: (): Promise<boolean> => Promise.resolve(false),
})
const idleResources = [{ run: succeed }]

/** The least code that checks an idle resource and replaces an unhealthy one. */
async function useChecked(
  work: (resource: PooledResource) => Promise<string>,
  healthy: boolean,
): Promise<string> {
  let resource = idleResources.pop()
  if (!resource) throw new Error('Pool exhausted')
  if (!(await Promise.resolve(healthy))) resource = await createResource()
  try {
    return await work(resource)
  } finally {
    idleResources.push(resource)
  }
}
const handWrittenResources = new HandWrittenResources()
const readWriteLock = new ReadWriteLock()
// The other rows have no read-write lock, so a write takes every unit of a weighted semaphore. There are
// just enough for every caller to read at once, because async-mutex loops over its free units.
const ALL_UNITS = 1_000
const handWrittenModes = new HandWrittenWeightedQueue(ALL_UNITS)
const asyncMutexModes = new AsyncMutexSemaphore(ALL_UNITS)
const semaphoreModes = new Semaphore(ALL_UNITS)
let nextMode = 0

/** Every tenth caller writes, so that readers queue in batches of nine. */
function mixedMode(): 'read' | 'write' {
  nextMode = (nextMode + 1) % 10
  return nextMode === 0 ? 'write' : 'read'
}

function mixedUnits(): number {
  return mixedMode() === 'write' ? ALL_UNITS : 1
}

/** The least code that hands each key over in arrival order and forgets it once it is free. */
class HandWrittenKeyedQueue {
  readonly #waiting = new Map<unknown, (() => void)[]>()

  async run(key: unknown, work: Run): Promise<string> {
    const waiting = this.#waiting.get(key)
    if (waiting) {
      const { promise, resolve } = Promise.withResolvers<void>()
      waiting.push(resolve)
      await promise
    } else {
      this.#waiting.set(key, [])
    }
    try {
      return await work()
    } finally {
      const next = this.#waiting.get(key)?.shift()
      if (next === undefined) this.#waiting.delete(key)
      else next()
    }
  }
}

const KEY_CAPACITY = 4

/** The least code that shares each key's weighted capacity in arrival order and forgets a free key. */
class HandWrittenKeyedWeightedQueue {
  readonly #active = new Map<string, HandWrittenWeightedQueue>()

  async run(key: string, { work, weight }: { work: Run; weight: number }): Promise<string> {
    let queue = this.#active.get(key)
    if (queue === undefined) {
      queue = new HandWrittenWeightedQueue(KEY_CAPACITY)
      this.#active.set(key, queue)
    }
    if (!queue.take(weight)) await queue.wait(weight)
    try {
      return await work()
    } finally {
      queue.add(weight)
      // Every weight fits a free key, so nobody can be waiting for it.
      if (queue.free === KEY_CAPACITY) this.#active.delete(key)
    }
  }
}

/** A map of locks that creates one for each key and never forgets it. */
class KeptLocks<Lock> {
  readonly #locks = new Map<string, Lock>()
  readonly #create: () => Lock

  constructor(create: () => Lock) {
    this.#create = create
  }

  for(key: string): Lock {
    const existing = this.#locks.get(key)
    if (existing !== undefined) return existing
    const lock = this.#create()
    this.#locks.set(key, lock)
    return lock
  }
}

/** Cycles through the keys. Each case runs in its own process, so its rows cannot share the position. */
function keysOf(count: number): () => string {
  const keys = Array.from({ length: count }, (_, index) => `account-${index}`)
  let next = 0
  return () => {
    next = (next + 1) % count
    return keys[next] ?? ''
  }
}

/** A key that nobody has used before and only its caller refers to. */
function newKey(): object {
  return {}
}

/** Locks that forget a free key, so that they also suit keys that never return. */
function forgettingKeyedLibraries(nextKey: () => unknown): Scenario['libraries'] {
  const handWritten = new HandWrittenKeyedQueue()
  const keyed = new KeyedMutex<unknown>()
  return {
    'hand-written': () => handWritten.run(nextKey(), succeed),
    resilience: () => keyed.runExclusive(nextKey(), succeed),
    'resilience (scope)': () => keyed.runExclusive(nextKey(), succeed, { scope: liveScope }),
    'resilience (signal)': () => keyed.runExclusive(nextKey(), succeed, { signal: liveSignal }),
  }
}

function keyedLibraries(count: number): Scenario['libraries'] {
  const nextKey = keysOf(count)
  const keptMutexes = new KeptLocks(() => new Mutex())
  const keptAsyncMutexes = new KeptLocks(() => new AsyncMutex())
  return {
    ...forgettingKeyedLibraries(nextKey),
    'resilience (kept Mutexes)': () => keptMutexes.for(nextKey()).runExclusive(succeed),
    'async-mutex (kept)': () => keptAsyncMutexes.for(nextKey()).runExclusive(succeed),
  }
}

function keyedWeightedLibraries(count: number, nextWeight: () => number): Scenario['libraries'] {
  const nextKey = keysOf(count)
  const handWritten = new HandWrittenKeyedWeightedQueue()
  const keyed = new KeyedSemaphore<string>(KEY_CAPACITY)
  const keptSemaphores = new KeptLocks(() => new Semaphore(KEY_CAPACITY))
  const keptAsyncMutexes = new KeptLocks(() => new AsyncMutexSemaphore(KEY_CAPACITY))
  return {
    'hand-written': () => handWritten.run(nextKey(), { work: succeed, weight: nextWeight() }),
    resilience: () => keyed.run(nextKey(), succeed, { weight: nextWeight() }),
    'resilience (scope)': () =>
      keyed.run(nextKey(), succeed, { weight: nextWeight(), scope: liveScope }),
    'resilience (signal)': () =>
      keyed.run(nextKey(), succeed, { weight: nextWeight(), signal: liveSignal }),
    'resilience (kept Semaphores)': () =>
      keptSemaphores.for(nextKey()).run(succeed, { weight: nextWeight() }),
    'async-mutex (kept)': () => keptAsyncMutexes.for(nextKey()).runExclusive(succeed, nextWeight()),
  }
}

/** The least code that shares outstanding work and forgets it once it finishes. */
class HandWrittenFlights {
  readonly #outstanding = new Map<unknown, Promise<string>>()

  run(key: unknown, work: Run): Promise<string> {
    const outstanding = this.#outstanding.get(key)
    if (outstanding) return outstanding
    const outcome = work().finally(() => {
      this.#outstanding.delete(key)
    })
    this.#outstanding.set(key, outcome)
    return outcome
  }
}

/** The least code that waits for one flight to finish before starting the next for its key. */
class HandWrittenAbandonedFlights {
  readonly #outstanding = new Map<string, Promise<string>>()

  run(key: string, work: Run): Promise<string> {
    const previous = this.#outstanding.get(key)
    if (previous === undefined) return this.#start(key, work)
    return previous.catch(() => {}).then(() => this.#start(key, work))
  }

  #start(key: string, work: Run): Promise<string> {
    const outcome = work()
    this.#outstanding.set(key, outcome)
    const clear = (): void => {
      if (this.#outstanding.get(key) === outcome) this.#outstanding.delete(key)
    }
    void outcome.then(clear, clear)
    return outcome
  }
}

/** The least code that closes flights, rejects their callers and waits for active work. */
class HandWrittenClosedFlights {
  #closed = false
  #outstanding: Promise<string> | undefined
  #rejectWaiter: ((reason: unknown) => void) | undefined

  run(work: Run): Promise<string> {
    if (this.#closed) return Promise.reject(error)
    const outcome = work()
    this.#outstanding = outcome
    return new Promise<string>((resolve, reject) => {
      this.#rejectWaiter = reject
      outcome.then(resolve, reject)
    })
  }

  close(): Promise<void> {
    this.#closed = true
    this.#rejectWaiter?.(error)
    const outcome = this.#outstanding
    if (outcome === undefined) return Promise.resolve()
    return outcome.then(
      () => {},
      () => {},
    )
  }
}

function flightLibraries(nextKey: () => unknown): Scenario['libraries'] {
  const handWritten = new HandWrittenFlights()
  const flights = new Singleflight<unknown, string>()
  const memoized = pMemoize((_key: unknown) => succeed(), { cache: false })
  return {
    'hand-written': () => handWritten.run(nextKey(), succeed),
    resilience: () => flights.run(nextKey(), succeed),
    'resilience (reads signal)': () =>
      flights.run(nextKey(), ({ signal }) => succeedWithSignal(signal)),
    'resilience (scope)': () => flights.run(nextKey(), succeed, { scope: liveScope }),
    'resilience (signal)': () => flights.run(nextKey(), succeed, { signal: liveSignal }),
    'p-memoize (no cache)': () => memoized(nextKey()),
  }
}

function flightAbandonedLibraries(count: number): Scenario['libraries'] {
  const nextKey = keysOf(count)
  const handWritten = new HandWrittenAbandonedFlights()
  const flights = new Singleflight<string, string>()
  const oldWork = async (): Promise<string> => {
    workCalls++
    await Promise.resolve()
    return 'abandoned'
  }
  const freshWork = (): Promise<string> => {
    workCalls++
    return Promise.resolve(VALUE)
  }
  return {
    'hand-written': (): Promise<string> => {
      const key = nextKey()
      void handWritten.run(key, oldWork)
      return handWritten.run(key, freshWork)
    },
    'resilience (signal)': (): Promise<string> => {
      const key = nextKey()
      const controller = new AbortController()
      const old = flights.run(key, oldWork, { signal: controller.signal })
      void old.catch(() => {})
      controller.abort(error)
      return flights.run(key, freshWork)
    },
    'resilience (scope)': (): Promise<string> => {
      const key = nextKey()
      const scope = createCancellationScope()
      const old = flights.run(key, oldWork, { scope })
      void old.catch(() => {})
      scope.cancel(error)
      return flights.run(key, freshWork)
    },
  }
}

function flightClosedLibraries(): Scenario['libraries'] {
  return {
    'hand-written': async (): Promise<string> => {
      const flights = new HandWrittenClosedFlights()
      const gate = Promise.withResolvers<string>()
      const wait = flights.run(() => {
        workCalls++
        return gate.promise
      })
      void wait.catch(() => {})
      const closing = flights.close()
      gate.resolve(VALUE)
      await Promise.allSettled([wait, closing])
      return VALUE
    },
    resilience: async (): Promise<string> => {
      const flights = new Singleflight<string, string>()
      const gate = Promise.withResolvers<string>()
      const wait = flights.run('ada', () => {
        workCalls++
        return gate.promise
      })
      void wait.catch(() => {})
      const closing = flights.close()
      gate.resolve(VALUE)
      await Promise.allSettled([wait, closing])
      return VALUE
    },
  }
}

/** The least code that lets any caller leave a queue in constant time. Its one slot is never free. */
class HandWrittenCancellableQueue {
  readonly #waiting = new Set<() => void>()

  acquire(signal: AbortSignal): Promise<void> {
    const { promise, resolve, reject } = Promise.withResolvers<void>()
    this.#waiting.add(resolve)
    signal.addEventListener(
      'abort',
      () => {
        this.#waiting.delete(resolve)
        reject(signal.reason)
      },
      { once: true },
    )
    return promise
  }
}

const handWrittenBlocked = new HandWrittenCancellableQueue()
const blockedSlot = new Semaphore(1)
blockedSlot.tryAcquire()
const blockedPool = new ResourcePool({ max: 1, create: (): string => VALUE })
void blockedPool.acquire()
const storm: (() => void)[] = []

/** Waits, then interrupts one waiter, newest first, once every operation of the batch is waiting. */
async function interruptWait(wait: Promise<unknown>, interrupt: () => void): Promise<string> {
  storm.push(interrupt)
  queueMicrotask(() => storm.pop()?.())
  try {
    await wait
  } catch (reason) {
    if (reason !== error) throw reason
    workCalls++
    return VALUE
  }
  throw new Error('Expected an interruption')
}

let nextWeight = 0

/** Cycles through weights of 1 to 4, so that the first waiting caller often does not fit. */
function mixedWeight(): number {
  nextWeight = (nextWeight % 4) + 1
  return nextWeight
}

export const scenarios: Readonly<Record<string, Scenario>> = {
  retry: {
    description: 'Retry, up to 3 calls. The first succeeds.',
    expected: VALUE,
    calls: 1,
    concurrency: 1,
    libraries: {
      'hand-written': () => handWrittenRetry(succeed),
      resilience: () => resilienceRetry.execute(succeedOperation),
      'resilience (list)': () => listRetry.run(succeed),
      cockatiel: () => cockatielRetry.execute(succeed),
      'p-retry': () => pRetry(succeed, pRetryOptions),
      'async-retry': () => asyncRetry(succeed, asyncRetryOptions),
      'exponential-backoff': () => backOff(succeed, backOffOptions),
      effect: () => Effect.runPromise(effectRetrySuccess),
    },
  },
  timeout: {
    description:
      'Timeout of 10 s. The work reads its signal, if it gets one, and finishes in time.',
    expected: VALUE,
    calls: 1,
    concurrency: 1,
    libraries: {
      'hand-written': () => handWrittenTimeout(succeedWithSignal),
      resilience: () => resilienceTimeout.execute(succeedInContext),
      'resilience (list)': () => listTimeout.run(({ signal }) => succeedWithSignal(signal)),
      'resilience (list, wrapped)': () => listWrapped(),
      cockatiel: () => cockatielTimeout.execute(({ signal }) => succeedWithSignal(signal)),
      'p-timeout (no signal)': () => pTimeout(succeedWithSignal(), { milliseconds: TIMEOUT_MS }),
      'opossum (no signal, with breaker)': () => breaker.fire(),
      effect: () => Effect.runPromise(effectTimeout),
    },
  },
  direct: {
    description: 'Run work under no policy at all.',
    expected: VALUE,
    calls: 1,
    concurrency: 1,
    libraries: {
      resilience: () => execute(succeed),
      'resilience (list)': () => listDirect.run(succeed),
    },
  },
  'timeout-unread': {
    description: 'Timeout of 10 s. The work never reads its signal.',
    expected: VALUE,
    calls: 1,
    concurrency: 1,
    libraries: {
      resilience: () => resilienceTimeout.execute(succeed),
      'resilience (list)': () => listTimeout.run(succeed),
    },
  },
  'timeout-nested': {
    description: 'Two timeouts, one inside the other. The work reads its signal.',
    expected: VALUE,
    calls: 1,
    concurrency: 1,
    libraries: {
      resilience: () => nestedTimeouts.execute(succeedInContext),
      'resilience (list)': () => listNested.run(({ signal }) => succeedWithSignal(signal)),
    },
  },
  'retry-timeout': {
    description: 'Retry around a timeout for each call. The first call succeeds.',
    expected: VALUE,
    calls: 1,
    concurrency: 1,
    libraries: {
      resilience: () => retryTimeout.execute(pipelineOperation),
      'resilience (list)': () => listRetryTimeout.run(({ signal }) => succeedWithSignal(signal)),
    },
  },
  'custom-step': {
    description: 'A step of the application that only runs what follows it.',
    expected: VALUE,
    calls: 1,
    concurrency: 1,
    libraries: {
      resilience: () => passThrough.execute(succeed),
      'resilience (list)': () => listStep.run(succeed),
    },
  },
  fallback: {
    description: 'Fallback to a constant. The work fails.',
    expected: FALLBACK,
    calls: 1,
    concurrency: 1,
    libraries: {
      'hand-written': () => fail().catch(() => FALLBACK),
      resilience: () => resilienceFallback.execute(fail),
      'resilience (list)': () => listFallback.run(fail),
      cockatiel: () => cockatielFallback.execute(fail),
      effect: () => Effect.runPromise(effectFallback),
    },
  },
  pipeline: {
    description: 'Fallback around retry around a timeout for each call. The first call succeeds.',
    expected: VALUE,
    calls: 1,
    concurrency: 1,
    libraries: {
      'hand-written': () =>
        handWrittenRetry(() => handWrittenTimeout(succeedWithSignal)).catch(() => FALLBACK),
      resilience: () => resiliencePipeline.execute(pipelineOperation),
      'resilience (list)': () => listPipeline.run(succeedInContext),
      cockatiel: () => cockatielPipeline.execute(({ signal }) => succeedWithSignal(signal)),
      'p-retry + p-timeout (no signal)': () =>
        pRetry(
          () => pTimeout(succeedWithSignal(), { milliseconds: TIMEOUT_MS }),
          pRetryOptions,
        ).catch(() => FALLBACK),
      effect: () => Effect.runPromise(effectPipeline),
    },
  },
  recovery: {
    description:
      'Retry that recovers on the third call after two 1 ms delays, with 1,000 operations at once.',
    expected: VALUE,
    calls: MAX_ATTEMPTS,
    // One operation alone would mostly measure its timers.
    concurrency: 1_000,
    libraries: {
      'hand-written': () => handWrittenRetry(recovering()),
      resilience: () => resilienceRetry.execute(recovering(), { semantics }),
      'resilience (list)': () => listRetry.run(recovering()),
      cockatiel: () => cockatielRetry.execute(recovering()),
      'p-retry': () => pRetry(recovering(), pRetryOptions),
      'async-retry': () => asyncRetry(recovering(), asyncRetryOptions),
      'exponential-backoff': () => backOff(recovering(), backOffOptions),
      effect: () =>
        Effect.runPromise(attemptWithoutSignal(recovering()).pipe(Effect.retry(effectRetry))),
    },
  },
  'retry-late': {
    description:
      'Retry after a 1 ms timeout, and use the late success of the first call, with 1,000 operations at once.',
    expected: VALUE,
    calls: 2,
    concurrency: 1_000,
    libraries: {
      'resilience (list)': () => listLate.run(succeedingLate()),
    },
  },
  'retry-fails': {
    description:
      'Retry that gives up after three calls with two 1 ms delays, with 1,000 operations at once.',
    expected: FALLBACK,
    calls: MAX_ATTEMPTS,
    concurrency: 1_000,
    libraries: {
      'resilience (list)': () => listRetry.run(fail).catch(() => FALLBACK),
      'resilience (list, all errors)': () => listAllErrors.run(fail).catch(() => FALLBACK),
    },
  },
  start: {
    description: 'Start an operation and wait for its outcome through the handle.',
    expected: VALUE,
    calls: 1,
    concurrency: 1,
    libraries: {
      resilience: async () => {
        const outcome = await start(succeedOperation).outcome
        return outcome.kind === 'success' ? outcome.value : outcome.kind
      },
      'resilience (list)': async () => listStarted.start().result,
    },
  },
  'external-signal': {
    description: 'Pass on the signal of a caller that lives on. The work reads its own signal.',
    expected: VALUE,
    calls: 1,
    concurrency: 1,
    libraries: {
      resilience: () => execute(pipelineOperation, { signal: liveSignal }),
      'resilience (timeout)': () =>
        resilienceTimeout.execute(pipelineOperation, { signal: liveSignal }),
      'resilience (list)': () =>
        listDirect.run(({ signal }) => succeedWithSignal(signal), { signal: liveSignal }),
      'resilience (list, timeout)': () =>
        listTimeout.run(({ signal }) => succeedWithSignal(signal), { signal: liveSignal }),
    },
  },
  nested: {
    description: 'Run an operation as the child of another.',
    expected: VALUE,
    calls: 1,
    concurrency: 1,
    libraries: {
      resilience: () => execute((parent) => execute(succeedOperation, { parent })),
    },
  },
  observed: {
    description: 'Report every lifecycle event of an operation to one observer.',
    expected: VALUE,
    calls: 1,
    concurrency: 1,
    libraries: {
      resilience: () => execute(succeedOperation, observed),
      'resilience (pipeline)': () => resiliencePipeline.execute(pipelineOperation, observed),
    },
  },
  'composed-per-call': {
    description: 'Compose the pipeline of fallback, retry and timeout again for each call.',
    expected: VALUE,
    calls: 1,
    concurrency: 1,
    libraries: {
      resilience: () =>
        compose(
          fallback(FALLBACK),
          retry({ maxAttempts: MAX_ATTEMPTS, schedule: fixed(`${BACKOFF_MS}ms`) }),
          timeout(`${TIMEOUT_MS}ms`),
        ).execute(pipelineOperation),
    },
  },
  permit: {
    description: 'Claim one free slot, release it immediately and return the value.',
    expected: VALUE,
    calls: 1,
    concurrency: 1,
    libraries: {
      'hand-written': () => {
        if (busy) throw new Error('Slot busy')
        busy = true
        workCalls++
        busy = false
        return Promise.resolve(VALUE)
      },
      resilience: () => {
        const permit = slot.tryAcquire()
        if (!permit) throw new Error('Slot busy')
        workCalls++
        permit.release()
        return Promise.resolve(VALUE)
      },
      'async-sema': () => {
        if (asyncSemaSlot.tryAcquire() === undefined) throw new Error('Slot busy')
        workCalls++
        asyncSemaSlot.release()
        return Promise.resolve(VALUE)
      },
    },
  },
  semaphore: {
    description: 'Hold a free slot through one asynchronous callback.',
    expected: VALUE,
    calls: 1,
    concurrency: 1,
    libraries: {
      'hand-written': async () => {
        if (busy) throw new Error('Slot busy')
        busy = true
        try {
          return await succeed()
        } finally {
          busy = false
        }
      },
      resilience: () => slot.run(succeed),
      'async-mutex': () => asyncMutexSlot.runExclusive(succeed),
      'async-sema': () => runWithSema(succeed),
    },
  },
  'semaphore-contended': {
    description:
      'Hold one slot through an asynchronous callback, with 1,000 callers queued for it at once.',
    expected: VALUE,
    calls: 1,
    concurrency: 1_000,
    libraries: {
      'hand-written': () => handWrittenQueue.run(succeed),
      resilience: () => contendedSlot.run(succeed),
      'resilience (scope)': () => contendedSlot.run(succeed, { scope: liveScope }),
      'resilience (signal)': () => contendedSlot.run(succeed, { signal: liveSignal }),
      'async-mutex': () => asyncMutexSlot.runExclusive(succeed),
      'async-sema': () => runWithSema(succeed),
    },
  },
  mutex: {
    description: 'Hold a free lock through one asynchronous callback.',
    expected: VALUE,
    calls: 1,
    concurrency: 1,
    libraries: {
      'hand-written': () => handWrittenQueue.run(succeed),
      resilience: () => mutex.runExclusive(succeed),
      'resilience (Semaphore)': () => slot.run(succeed),
      'async-mutex': () => asyncMutex.runExclusive(succeed),
      'async-sema': () => runWithSema(succeed),
    },
  },
  'mutex-acquire': {
    description: 'Wait for a free lock, then release it explicitly.',
    expected: VALUE,
    calls: 1,
    concurrency: 1,
    libraries: {
      'hand-written': async () => {
        if (busy) throw new Error('Lock busy')
        busy = true
        await settled
        workCalls++
        busy = false
        return VALUE
      },
      resilience: async () => {
        const permit = await mutex.acquire()
        workCalls++
        permit.release()
        return VALUE
      },
      'resilience (using)': async () => {
        using _permit = await mutex.acquire()
        workCalls++
        return VALUE
      },
      'async-mutex': async () => {
        const release = await asyncMutex.acquire()
        workCalls++
        release()
        return VALUE
      },
      'async-sema': async () => {
        await asyncSemaSlot.acquire()
        workCalls++
        asyncSemaSlot.release()
        return VALUE
      },
    },
  },
  'mutex-contended': {
    description:
      'Hold a lock through an asynchronous callback, with 1,000 callers queued for it at once.',
    expected: VALUE,
    calls: 1,
    concurrency: 1_000,
    libraries: {
      'hand-written': () => handWrittenQueue.run(succeed),
      resilience: () => mutex.runExclusive(succeed),
      'resilience (scope)': () => mutex.runExclusive(succeed, { scope: liveScope }),
      'resilience (signal)': () => mutex.runExclusive(succeed, { signal: liveSignal }),
      'resilience (Semaphore)': () => slot.run(succeed),
      'async-mutex': () => asyncMutex.runExclusive(succeed),
      'async-sema': () => runWithSema(succeed),
    },
  },
  'pool-use': {
    description: 'Borrow one warm resource through an asynchronous callback.',
    expected: VALUE,
    calls: 1,
    concurrency: 1,
    libraries: {
      'hand-written': async () => {
        const resource = idleResources.pop()
        if (!resource) throw new Error('Pool exhausted')
        try {
          return await resource.run()
        } finally {
          idleResources.push(resource)
        }
      },
      'generic-pool': () => generic.use((resource) => resource.run()),
      resilience: () => resourcePool.use((resource) => resource.run()),
      'generic-pool (release)': async () => {
        const resource = await generic.acquire()
        try {
          return await resource.run()
        } finally {
          await generic.release(resource)
        }
      },
      'resilience (await using)': async () => {
        await using lease = await resourcePool.acquire()
        return await lease.value.run()
      },
      'resilience (lease)': async () => {
        const lease = await resourcePool.acquire()
        try {
          return await lease.value.run()
        } finally {
          await lease.release()
        }
      },
    },
  },
  'pool-validate': {
    description: 'Check one warm resource asynchronously and borrow it.',
    expected: VALUE,
    calls: 1,
    concurrency: 1,
    libraries: {
      'hand-written': () => useChecked((resource) => resource.run(), true),
      'generic-pool': () => genericValidating.use((resource) => resource.run()),
      resilience: () => validatingPool.use((resource) => resource.run()),
    },
  },
  'pool-replace': {
    description:
      'Check one idle resource, discard it as unhealthy, then create and borrow another.',
    expected: VALUE,
    calls: 1,
    concurrency: 1,
    libraries: {
      'hand-written': () => useChecked((resource) => resource.run(), false),
      'generic-pool': () => genericReplacing.use((resource) => resource.run()),
      resilience: () => replacingPool.use((resource) => resource.run()),
    },
  },
  'pool-contended': {
    description: 'Share one warm resource between 1,000 callers queued at once.',
    expected: VALUE,
    calls: 1,
    concurrency: 1_000,
    libraries: {
      'hand-written': () => handWrittenResources.use((resource) => resource.run()),
      'generic-pool': () => generic.use((resource) => resource.run()),
      resilience: () => resourcePool.use((resource) => resource.run()),
      'resilience (scope)': () =>
        resourcePool.use((resource) => resource.run(), { scope: liveScope }),
      'resilience (signal)': () =>
        resourcePool.use((resource) => resource.run(), { signal: liveSignal }),
    },
  },
  'pool-warm-resize': {
    description: 'Warm two slots, shrink to one and serve a borrower waiting for growth.',
    expected: VALUE,
    calls: 1,
    concurrency: 1,
    libraries: {
      resilience: async () => {
        const pool = new ResourcePool({ max: 2, create: createResource })
        await pool.warmup(2)
        pool.resize(1)
        const held = await pool.acquire()
        const waiting = pool.use((resource) => resource.run())
        pool.resize(2)
        const result = await waiting
        await held.release()
        return result
      },
    },
  },
  'pool-expire': {
    description: 'Replace an expired idle resource before the timer turn.',
    expected: VALUE,
    calls: 1,
    concurrency: 1,
    libraries: {
      resilience: async () => {
        const pool = new ResourcePool({ max: 1, create: createResource, idleTimeout: '0s' })
        await pool.warmup(1)
        const result = await pool.use((resource) => resource.run())
        void pool.close()
        return result
      },
    },
  },
  'pool-shutdown': {
    description:
      'Borrow one resource from a warm two-slot pool, close it and drain all destruction on release.',
    expected: VALUE,
    calls: 1,
    concurrency: 1,
    libraries: {
      'hand-written': async () => {
        const idle = [{ run: succeed }, { run: succeed }]
        const closing: Promise<void>[] = []
        const lease = idle.pop()
        if (!lease) throw new Error('Pool exhausted')
        for (const _resource of idle) closing.push(Promise.resolve())
        const result = await lease.run()
        closing.push(Promise.resolve())
        await Promise.all(closing)
        return result
      },
      resilience: async () => {
        const pool = new ResourcePool({
          max: 2,
          create: createResource,
          destroy: (): Promise<void> => Promise.resolve(),
        })
        await pool.warmup(2)
        const lease = await pool.acquire()
        const closing = pool.close()
        const result = await lease.value.run()
        await lease.release()
        await closing
        return result
      },
      'resilience (dispose)': async () => {
        await using pool = new ResourcePool({
          max: 2,
          create: createResource,
          destroy: (): Promise<void> => Promise.resolve(),
        })
        await pool.warmup(2)
        const lease = await pool.acquire()
        const result = await lease.value.run()
        await lease.release()
        return result
      },
    },
  },
  'pool-reconcile': {
    description:
      'Quarantine a failed destruction, restore its slot by explicit reconciliation and serve a waiting borrower.',
    expected: VALUE,
    calls: 1,
    concurrency: 1,
    libraries: {
      resilience: async () => {
        let next = 0
        const pool = new ResourcePool<number>({
          max: 1,
          create: (): number => ++next,
          destroy: (id): Promise<void> => (id === 1 ? Promise.reject(error) : Promise.resolve()),
        })
        const first = await pool.acquire()
        first.invalidate()
        await first.release()
        const waiting = pool.use(() => succeed())
        const [failure] = pool.destructionFailures
        if (!failure || !pool.reconcile(failure)) throw new Error('Expected a quarantined slot')
        const result = await waiting
        await pool.close()
        return result
      },
      'resilience (onDiagnostic)': async () => {
        let next = 0
        let failure: DestructionFailure<number> | undefined
        const pool = new ResourcePool<number>({
          max: 1,
          create: (): number => ++next,
          destroy: (id): Promise<void> => (id === 1 ? Promise.reject(error) : Promise.resolve()),
          onDiagnostic: (diagnostic): void => {
            if (diagnostic.type === 'destruction.failed') failure = diagnostic.failure
          },
        })
        const first = await pool.acquire()
        first.invalidate()
        await first.release()
        const waiting = pool.use(() => succeed())
        if (!failure) throw new Error('Expected a diagnostic failure')
        const reconciled: boolean = pool.reconcile(failure)
        if (!reconciled) throw new Error('Expected reconciliation to restore the slot')
        const result = await waiting
        await pool.close()
        return result
      },
    },
  },
  'pool-create': {
    description: 'Create a resource asynchronously, borrow it once and discard it.',
    expected: VALUE,
    calls: 1,
    concurrency: 1,
    libraries: {
      'hand-written': async () => (await createResource()).run(),
      'generic-pool': async () => {
        const resource = await generic.acquire()
        try {
          return await resource.run()
        } finally {
          await generic.destroy(resource)
        }
      },
      resilience: () => useOnce(({ run }) => run()),
      'resilience (scope)': () => useOnce(({ run }) => run(), { scope: liveScope }),
      'resilience (signal)': () => useOnce(({ run }) => run(), { signal: liveSignal }),
    },
  },
  'pool-cancellation': {
    description:
      'Queue 10,000 callers for a borrowed resource, each with its own interruption source, then interrupt them all.',
    expected: VALUE,
    calls: 1,
    concurrency: 10_000,
    libraries: {
      'hand-written (signal)': () => {
        const controller = new AbortController()
        return interruptWait(handWrittenBlocked.acquire(controller.signal), () =>
          controller.abort(error),
        )
      },
      'resilience (signal)': () => {
        const controller = new AbortController()
        return interruptWait(blockedPool.acquire({ signal: controller.signal }), () =>
          controller.abort(error),
        )
      },
      'resilience (scope)': () => {
        const scope = createCancellationScope()
        return interruptWait(blockedPool.acquire({ scope }), () => scope.cancel(error))
      },
    },
  },
  'lock-read': {
    description: 'Hold a free read-write lock to read through one asynchronous callback.',
    expected: VALUE,
    calls: 1,
    concurrency: 1,
    libraries: {
      'hand-written': () => handWrittenModes.run(succeed, 1),
      resilience: () => readWriteLock.read(succeed),
      'resilience (Semaphore)': () => semaphoreModes.run(succeed, { weight: 1 }),
      'async-mutex': () => asyncMutexModes.runExclusive(succeed, 1),
    },
  },
  'lock-write': {
    description: 'Hold a free read-write lock to write through one asynchronous callback.',
    expected: VALUE,
    calls: 1,
    concurrency: 1,
    libraries: {
      'hand-written': () => handWrittenModes.run(succeed, ALL_UNITS),
      resilience: () => readWriteLock.write(succeed),
      'resilience (Semaphore)': () => semaphoreModes.run(succeed, { weight: ALL_UNITS }),
      'async-mutex': () => asyncMutexModes.runExclusive(succeed, ALL_UNITS),
    },
  },
  'lock-contended': {
    description:
      'Share a read-write lock between 1,000 callers queued at once, of whom every tenth writes.',
    expected: VALUE,
    calls: 1,
    concurrency: 1_000,
    libraries: {
      'hand-written': () => handWrittenModes.run(succeed, mixedUnits()),
      resilience: () => readWriteLock[mixedMode()](succeed),
      'resilience (scope)': () => readWriteLock[mixedMode()](succeed, { scope: liveScope }),
      'resilience (signal)': () => readWriteLock[mixedMode()](succeed, { signal: liveSignal }),
      'resilience (Semaphore)': () => semaphoreModes.run(succeed, { weight: mixedUnits() }),
      'async-mutex': () => asyncMutexModes.runExclusive(succeed, mixedUnits()),
    },
  },
  'keyed-reuse': {
    description: 'Hold one of 10 free keys at a time through one asynchronous callback.',
    expected: VALUE,
    calls: 1,
    concurrency: 1,
    libraries: keyedLibraries(10),
  },
  'keyed-independent': {
    description: 'Hold 1,000 free keys at once, each through one asynchronous callback.',
    expected: VALUE,
    calls: 1,
    concurrency: 1_000,
    libraries: keyedLibraries(1_000),
  },
  'keyed-contended': {
    description: 'Share 10 keys between 1,000 callers queued at once.',
    expected: VALUE,
    calls: 1,
    concurrency: 1_000,
    libraries: keyedLibraries(10),
  },
  'keyed-unique': {
    description: 'Hold a new object key each time through one asynchronous callback.',
    expected: VALUE,
    calls: 1,
    concurrency: 1,
    libraries: forgettingKeyedLibraries(newKey),
  },
  'keyed-weighted-reuse': {
    description:
      'Hold two of the four units of one of 10 free keys at a time through one asynchronous callback.',
    expected: VALUE,
    calls: 1,
    concurrency: 1,
    libraries: keyedWeightedLibraries(10, () => 2),
  },
  'keyed-weighted-independent': {
    description:
      'Hold two of the four units of 1,000 free keys at once, each through one asynchronous callback.',
    expected: VALUE,
    calls: 1,
    concurrency: 1_000,
    libraries: keyedWeightedLibraries(1_000, () => 2),
  },
  'keyed-weighted-contended': {
    description:
      'Share 10 keys of four units between 1,000 callers queued at once, with weights from 1 to 4.',
    expected: VALUE,
    calls: 1,
    concurrency: 1_000,
    libraries: keyedWeightedLibraries(10, mixedWeight),
  },
  'flight-reuse': {
    description:
      'Run one asynchronous callback at a time for one of 10 keys, with nobody to share it.',
    expected: VALUE,
    calls: 1,
    concurrency: 1,
    libraries: flightLibraries(keysOf(10)),
  },
  'flight-independent': {
    description: 'Run 1,000 asynchronous callbacks at once, each for its own key.',
    expected: VALUE,
    calls: 1,
    concurrency: 1_000,
    libraries: flightLibraries(keysOf(1_000)),
  },
  'flight-shared': {
    description: 'Share one asynchronous callback between 1,000 callers of one key.',
    expected: VALUE,
    calls: 1,
    concurrency: 1_000,
    libraries: flightLibraries(keysOf(1)),
  },
  'flight-crowd': {
    description: 'Share one asynchronous callback between 10,000 callers of one key.',
    expected: VALUE,
    calls: 1,
    concurrency: 10_000,
    libraries: flightLibraries(keysOf(1)),
  },
  'flight-unique': {
    description: 'Run one asynchronous callback at a time, each for a new object key.',
    expected: VALUE,
    calls: 1,
    concurrency: 1,
    libraries: flightLibraries(newKey),
  },
  'flight-abandoned': {
    description:
      'Abandon one flight, then start a replacement that waits for the abandoned work to finish.',
    expected: VALUE,
    calls: 2,
    concurrency: 1,
    libraries: flightAbandonedLibraries(10),
  },
  'flight-closed': {
    description:
      'Construct one flight, close it while its work is active, reject its waiter and drain.',
    expected: VALUE,
    calls: 1,
    concurrency: 1,
    libraries: flightClosedLibraries(),
  },
  'semaphore-cancellation': {
    description:
      'Queue 10,000 callers, each with its own interruption source, then interrupt them all.',
    expected: VALUE,
    calls: 1,
    concurrency: 10_000,
    libraries: {
      'hand-written (signal)': () => {
        const controller = new AbortController()
        return interruptWait(handWrittenBlocked.acquire(controller.signal), () =>
          controller.abort(error),
        )
      },
      'resilience (signal)': () => {
        const controller = new AbortController()
        return interruptWait(blockedSlot.acquire({ signal: controller.signal }), () =>
          controller.abort(error),
        )
      },
      'resilience (scope)': () => {
        const scope = createCancellationScope()
        return interruptWait(blockedSlot.acquire({ scope }), () => scope.cancel(error))
      },
    },
  },
  'semaphore-weighted': {
    description: 'Hold two of four free units through one asynchronous callback.',
    expected: VALUE,
    calls: 1,
    concurrency: 1,
    libraries: {
      'hand-written': () => handWrittenWeighted.run(succeed, 2),
      resilience: () => weightedSlots.run(succeed, { weight: 2 }),
      'async-mutex': () => asyncMutexWeighted.runExclusive(succeed, 2),
    },
  },
  'semaphore-weighted-contended': {
    description:
      'Share four units between 1,000 callers queued at once, with weights cycling from 1 to 4.',
    expected: VALUE,
    calls: 1,
    concurrency: 1_000,
    libraries: {
      'hand-written': () => handWrittenWeighted.run(succeed, mixedWeight()),
      resilience: () => weightedSlots.run(succeed, { weight: mixedWeight() }),
      'resilience (scope)': () =>
        weightedSlots.run(succeed, { weight: mixedWeight(), scope: liveScope }),
      'async-mutex': () => asyncMutexWeighted.runExclusive(succeed, mixedWeight()),
    },
  },
  'semaphore-resize': {
    description: 'Queue one caller, then grow the capacity to admit it and shrink it again.',
    expected: VALUE,
    calls: 1,
    concurrency: 1,
    libraries: {
      'hand-written': () => {
        if (!handWrittenResized.take(1)) throw new Error('Slot busy')
        const result = handWrittenResized.run(succeed, 1)
        handWrittenResized.add(1)
        handWrittenResized.add(-1)
        handWrittenResized.add(1)
        return result
      },
      resilience: () => {
        const owner = resizedSlots.tryAcquire()
        if (!owner) throw new Error('Slot busy')
        const result = resizedSlots.run(succeed)
        resizedSlots.resize(2)
        resizedSlots.resize(1)
        owner.release()
        return result
      },
    },
  },
  deferred: {
    description:
      'Create a promise with its resolver kept separate, resolve it once and await the value.',
    expected: VALUE,
    calls: 1,
    concurrency: 1,
    libraries: {
      'Promise.withResolvers()': () => {
        workCalls++
        const { promise, resolve } = Promise.withResolvers<string>()
        resolve(VALUE)
        return promise
      },
      resilience: () => {
        workCalls++
        const deferred = new Deferred<string>()
        deferred.resolve(VALUE)
        return deferred.promise
      },
    },
  },
  'condition-plain': {
    description: 'Register one plain wait, notify one and await it.',
    expected: VALUE,
    calls: 1,
    concurrency: 1,
    libraries: conditionWake(0),
  },
  'condition-mixed': {
    description: 'Register a plain wait behind 32 false predicates, notify one and await it.',
    expected: VALUE,
    calls: 1,
    concurrency: 1,
    libraries: conditionWake(32),
  },
  'signal-set': {
    description: 'Wait on a signal that is already set.',
    expected: VALUE,
    calls: 1,
    concurrency: 1,
    libraries: {
      'hand-written': () => passSet(() => handWrittenSet.wait()),
      resilience: () => passSet(() => resilienceSet.wait()),
      'resilience (signal and scope)': () =>
        passSet(() => resilienceSet.wait({ signal: liveSignal, scope: liveScope })),
    },
  },
  'signal-wake': {
    description: 'Wait on an unset signal, then set it to wake the waiter.',
    expected: VALUE,
    calls: 1,
    concurrency: 1,
    libraries: {
      'hand-written': () => wake(handWrittenSignal, () => handWrittenSignal.wait()),
      resilience: () => wake(resilienceSignal, () => resilienceSignal.wait()),
    },
  },
  'signal-interruptible': {
    description:
      'Wait on an unset signal with an interruption source that stays live, then set it.',
    expected: VALUE,
    calls: 1,
    concurrency: 1,
    libraries: {
      'hand-written (signal)': () =>
        wake(handWrittenSignal, () =>
          handWrittenInterruptible(handWrittenSignal.wait(), liveSignal),
        ),
      'resilience (signal)': () =>
        wake(resilienceSignal, () => resilienceSignal.wait({ signal: liveSignal })),
      'resilience (scope)': () =>
        wake(resilienceSignal, () => resilienceSignal.wait({ scope: liveScope })),
      'resilience (signal and scope)': () =>
        wake(resilienceSignal, () =>
          resilienceSignal.wait({ signal: liveSignal, scope: liveScope }),
        ),
    },
  },
  'task-group': {
    description: 'Start one asynchronous child and wait for completion.',
    expected: VALUE,
    calls: 1,
    concurrency: 1,
    libraries: {
      'Promise.all': async () => {
        // oxlint-disable-next-line unicorn/no-single-promise-in-promise-methods -- Measure the single-child baseline for Promise.all.
        await Promise.all([succeed()])
        return VALUE
      },
      'Promise.allSettled': async () => {
        await Promise.allSettled([succeed()])
        return VALUE
      },
      resilience: () =>
        withTaskGroup((group) => {
          void group.spawn(succeed)
          return VALUE
        }),
    },
  },
  'task-group-sync': {
    description: 'Run one synchronous child and wait for completion.',
    expected: VALUE,
    calls: 1,
    concurrency: 1,
    libraries: {
      'Promise.all': async () => {
        // oxlint-disable-next-line unicorn/no-single-promise-in-promise-methods, typescript/await-thenable -- Measure how Promise.all handles a synchronous child.
        await Promise.all([succeedNow()])
        return VALUE
      },
      'Promise.allSettled': async () => {
        // oxlint-disable-next-line typescript/await-thenable -- Measure how Promise.allSettled handles a synchronous child.
        await Promise.allSettled([succeedNow()])
        return VALUE
      },
      resilience: () =>
        withTaskGroup((group) => {
          void group.spawn(succeedNow)
          return VALUE
        }),
    },
  },
  'task-group-fan-out-10': fanOut(10),
  'task-group-fan-out-100': fanOut(100),
  'task-group-fan-out-1000': fanOut(1_000),
  'task-group-churn': {
    description:
      'Run 1,000 asynchronous children one after another, then wait for them all. The time is for the whole sequence.',
    expected: VALUE,
    calls: 1_000,
    concurrency: 1,
    libraries: {
      'hand-written': async () => {
        for (let i = 0; i < 1_000; i++) await succeed()
        return VALUE
      },
      'Promise.all': async () => {
        const children: Promise<string>[] = []
        for (let i = 0; i < 1_000; i++) {
          const child = succeed()
          children.push(child)
          await child
        }
        await Promise.all(children)
        return VALUE
      },
      resilience: () =>
        withTaskGroup(async (group) => {
          for (let i = 0; i < 1_000; i++) await group.spawn(succeed)
          return VALUE
        }),
    },
  },
  'task-group-nested': {
    description:
      'Start 10 nested lists of 10 asynchronous children and wait for them all. The time is for the whole tree.',
    expected: VALUE,
    calls: 100,
    concurrency: 1,
    libraries: {
      'Promise.all': async () => {
        await Promise.all(
          Array.from({ length: 10 }, () => Promise.all(Array.from({ length: 10 }, succeed))),
        )
        return VALUE
      },
      'Promise.allSettled': async () => {
        await Promise.allSettled(
          Array.from({ length: 10 }, () => Promise.allSettled(Array.from({ length: 10 }, succeed))),
        )
        return VALUE
      },
      resilience: () =>
        withTaskGroup((group) => {
          for (let i = 0; i < 10; i++) {
            void group.spawn(({ signal }) =>
              withTaskGroup(
                (nested) => {
                  for (let j = 0; j < 10; j++) void nested.spawn(succeed)
                },
                { signal },
              ),
            )
          }
          return VALUE
        }),
    },
  },
  'task-group-cancel': {
    description:
      'Cancel 1,000 children that each listen for it and wait for them all. The time is for the whole list.',
    expected: error.message,
    calls: 1_000,
    concurrency: 1,
    libraries: {
      'Promise.allSettled': async () => {
        const controller = new AbortController()
        const { signal } = controller
        const children = Array.from({ length: 1_000 }, () => untilAborted(signal))
        controller.abort(error)
        await Promise.allSettled(children)
        return messageOf(signal.reason)
      },
      resilience: () =>
        withTaskGroup((group) => {
          for (let i = 0; i < 1_000; i++) void group.spawn(({ signal }) => untilAborted(signal))
          group.cancel(error)
        }).then(() => VALUE, messageOf),
    },
  },
  'task-group-failure': {
    description: 'Fail one of two children, abort the other and report the failure once both end.',
    expected: error.message,
    calls: 2,
    concurrency: 1,
    libraries: {
      'hand-written': async () => {
        const controller = new AbortController()
        const { signal } = controller
        const children = [untilAborted(signal), fail()]
        for (const child of children) child.catch((cause: unknown) => controller.abort(cause))
        await Promise.allSettled(children)
        return messageOf(signal.reason)
      },
      resilience: () =>
        withTaskGroup((group) => {
          void group.spawn(({ signal }) => untilAborted(signal))
          void group.spawn(fail)
        }).then(() => VALUE, messageOf),
    },
  },
  'task-group-track': {
    description: 'Start one operation and wait for its outcome and quiescence.',
    expected: VALUE,
    calls: 1,
    concurrency: 1,
    libraries: {
      'hand-written': async () => {
        const handle = start(succeed)
        const outcome = await handle.outcome
        await handle.quiescence
        if (outcome.kind !== 'success') throw outcome.error
        return outcome.value
      },
      resilience: () => withTaskGroup((group) => group.track(() => start(succeed))),
    },
  },
  'task-group-track-failure': {
    description: 'Fail one of two operations, cancel the other and wait for both to finish.',
    expected: error.message,
    calls: 2,
    concurrency: 1,
    libraries: {
      'hand-written': async () => {
        const handles = [start(({ signal }) => untilAborted(signal)), start(fail)]
        let failure: { readonly error: unknown } | undefined
        for (const { outcome } of handles) {
          void outcome.then((ended) => {
            if (ended.kind === 'success' || failure !== undefined) return
            failure = ended
            for (const handle of handles) handle.cancel(ended.error)
          })
        }
        await Promise.all(handles.map(({ quiescence }) => quiescence))
        return messageOf(failure?.error)
      },
      resilience: () =>
        withTaskGroup((group) => {
          void group.track(() => start(({ signal }) => untilAborted(signal)))
          void group.track(() => start(fail))
        }).then(() => VALUE, messageOf),
    },
  },
  'queue-buffered': {
    description: 'Enqueue a value, then dequeue it.',
    expected: VALUE,
    calls: 1,
    concurrency: 1,
    libraries: queueLibraries('producer'),
  },
  'queue-handoff': {
    description: 'Wait for a value, then enqueue it.',
    expected: VALUE,
    calls: 1,
    concurrency: 1,
    libraries: {
      ...queueLibraries('consumer'),
      'resilience (rendezvous)': passValue(undefined, rendezvousQueue).consumer,
    },
  },
  'queue-rendezvous': {
    description: 'Wait for a consumer without a buffer, then dequeue the value.',
    expected: VALUE,
    calls: 1,
    concurrency: 1,
    libraries: {
      resilience: handOver(),
      'resilience (signal)': handOver({ signal: liveSignal }),
      'resilience (scope)': handOver({ scope: liveScope }),
    },
  },
  latch: {
    description: 'Create a latch, start waiting for it and make the two reports that open it.',
    expected: VALUE,
    calls: 1,
    concurrency: 1,
    libraries: {
      'hand-written': () => openLatch(new HandWrittenLatch(2)),
      resilience: () => openLatch(new CountdownLatch(2)),
      'resilience (scope)': () => openLatch(new CountdownLatch(2), { scope: liveScope }),
      'resilience (signal)': () => openLatch(new CountdownLatch(2), { signal: liveSignal }),
    },
  },
  'latch-shared': {
    description: 'Open a latch that 1,000 callers are waiting for.',
    expected: VALUE,
    calls: 1,
    concurrency: 1_000,
    libraries: {
      'hand-written': shareLatch(() => new HandWrittenLatch(1)),
      resilience: shareLatch(() => new CountdownLatch(1)),
      'resilience (scope)': shareLatch(() => new CountdownLatch(1), {
        scope: liveScope,
      }),
      'resilience (signal)': shareLatch(() => new CountdownLatch(1), {
        signal: liveSignal,
      }),
    },
  },
  barrier: {
    description: 'Complete a round of two participants at a barrier that lives on.',
    expected: VALUE,
    calls: 1,
    concurrency: 1,
    libraries: {
      'hand-written': meet(new HandWrittenBarrier(2)),
      resilience: meet(new Barrier(2)),
      'resilience (scope)': meet(new Barrier(2), { scope: liveScope }),
      'resilience (signal)': meet(new Barrier(2), { signal: liveSignal }),
    },
  },
  'barrier-shared': {
    description: 'Complete a round of 1,000 participants.',
    expected: VALUE,
    calls: 1,
    concurrency: 1_000,
    libraries: {
      'hand-written': shareBarrier((participants) => new HandWrittenBarrier(participants)),
      resilience: shareBarrier((participants) => new Barrier(participants)),
      'resilience (scope)': shareBarrier((participants) => new Barrier(participants), {
        scope: liveScope,
      }),
      'resilience (signal)': shareBarrier((participants) => new Barrier(participants), {
        signal: liveSignal,
      }),
    },
  },
  'signal-auto-reset': {
    description: 'Wait on an automatic-reset signal, then set it to wake the waiter.',
    expected: VALUE,
    calls: 1,
    concurrency: 1,
    libraries: autoResetLibraries,
  },
  'queue-overflow': {
    description: 'Replace the only value of a full queue.',
    expected: VALUE,
    calls: 1,
    concurrency: 1,
    libraries: {
      resilience: replaceValue(evictingQueue),
      'resilience (lowest)': replaceValue(displacingQueue),
      'resilience (custom)': replaceValue(customEvictingQueue),
    },
  },
  'queue-ordered': {
    description: 'Fill a queue with 1,000 values of 10 priorities, then take them.',
    expected: VALUE,
    calls: ITERATED,
    concurrency: ITERATED,
    libraries: {
      'resilience (fifo)': (): Promise<string> => drainRanked(),
      'resilience (priority)': (): Promise<string> => drainRanked({ priority }),
      'resilience (aging)': (): Promise<string> => drainRanked({ priority, ageByOneEvery: '1s' }),
      'resilience (comparator)': (): Promise<string> =>
        drainRanked({ compare: (left, right) => priority(right) - priority(left) }),
    },
  },
  'queue-fair': {
    description: 'Fill a queue with 1,000 values of 10 groups, then take them.',
    expected: VALUE,
    calls: ITERATED,
    concurrency: ITERATED,
    libraries: {
      resilience: (): Promise<string> => drainRanked({ fairBy: priority }),
      'resilience (shares)': (): Promise<string> =>
        drainRanked({ fairBy: priority, share: (each) => 1 + (priority(each) % 3) }),
      'resilience (priority)': (): Promise<string> =>
        drainRanked({ fairBy: ({ value }) => value, priority }),
    },
  },
  'queue-expiring': {
    description: 'Fill a queue with 1,000 values that expire, then take them.',
    expected: VALUE,
    calls: ITERATED,
    concurrency: ITERATED,
    libraries: {
      resilience: (): Promise<string> => drainExpiring(() => '1m'),
      'resilience (mixed)': (): Promise<string> =>
        drainExpiring((each) => `${10 - priority(each)}m`),
    },
  },
  'queue-composed': {
    description:
      'Pass 1,000 values through a queue with groups, aging, lifetimes, eviction and marks.',
    expected: VALUE,
    calls: ITERATED,
    concurrency: 1,
    libraries: {
      resilience: (): Promise<string> => passComposed(),
      'resilience (observed)': (): Promise<string> => passComposed(() => {}),
    },
  },
  'queue-max-wait': {
    description: 'Wait for a value for at most a minute, then enqueue it.',
    expected: VALUE,
    calls: 1,
    concurrency: 1,
    libraries: {
      resilience: passValue({ maxWait: '1m' }).consumer,
      'resilience (scope)': passValue({ maxWait: '1m', scope: liveScope }).consumer,
    },
  },
  'queue-ready': {
    description: 'Pass 1,000 values in batches of 4, waiting for readiness after each batch.',
    expected: VALUE,
    calls: ITERATED,
    concurrency: 1,
    libraries: {
      resilience: (): Promise<string> => crossMarks(),
      'resilience (signal)': (): Promise<string> => crossMarks({ signal: liveSignal }),
    },
  },
  'queue-scheduled': {
    description: 'Wait for a value, then enqueue it, with a custom scheduler.',
    expected: VALUE,
    calls: 1,
    concurrency: 1,
    libraries: {
      resilience: passValue(undefined, scheduledQueue).consumer,
    },
  },
  'queue-iterate': {
    description: 'Fill and close a queue, then iterate its 1,000 values.',
    expected: VALUE,
    calls: ITERATED,
    concurrency: ITERATED,
    libraries: {
      'hand-written': (): Promise<string> => iterate(handWrittenIterable()),
      resilience: (): Promise<string> => iterate(filledQueue()),
      'resilience (signal)': (): Promise<string> =>
        iterate(filledQueue().items({ signal: liveSignal })),
    },
  },
  'queue-full': {
    description: 'Let 1,000 producers wait for one place, then take their values.',
    expected: VALUE,
    calls: ITERATED,
    concurrency: ITERATED,
    libraries: {
      'hand-written': pushThrough(new HandWrittenFullQueue()),
      resilience: pushThrough(fullQueue()),
      'resilience (signal)': pushThrough(fullQueue({ signal: liveSignal })),
      'resilience (scope)': pushThrough(fullQueue({ scope: liveScope })),
    },
  },
  'drain-register': {
    description: 'Register a participant beside another and release it.',
    expected: VALUE,
    calls: 1,
    concurrency: 1,
    libraries: {
      resilience: participate(new DrainController()),
      'resilience (observed)': participate(new DrainController({ onEvent: (): void => {} })),
    },
  },
  'drain-cycle': {
    description: 'Register a participant, drain it and resume.',
    expected: VALUE,
    calls: 1,
    concurrency: 1,
    libraries: {
      resilience: drainOnce(),
      'resilience (signal)': drainOnce({ signal: liveSignal }),
      'resilience (scope)': drainOnce({ scope: liveScope }),
    },
  },
  shutdown: {
    description: 'Construct a shutdown of two stages with two components each, and run it.',
    expected: VALUE,
    calls: 1,
    concurrency: 1,
    libraries: {
      resilience: shutDown(),
      'resilience (observed)': shutDown(() => {}),
    },
  },
  'gate-free': {
    description: 'Run one asynchronous callback under a permit of a gate with room.',
    expected: VALUE,
    calls: 1,
    concurrency: 1,
    libraries: {
      'resilience (Semaphore)': passSemaphore(new Semaphore(1)),
      resilience: passGate(new Gate({ concurrency: 1 })),
      'resilience (observed)': passGate(new Gate({ concurrency: 1, onEvent: (): void => {} })),
    },
  },
  'gate-contended': {
    description: 'Run an asynchronous callback in each of 1,000 callers that ask a gate at once.',
    expected: VALUE,
    calls: 1,
    concurrency: 1_000,
    libraries: {
      'resilience (Semaphore)': passSemaphore(new Semaphore(1)),
      resilience: passGate(new Gate({ concurrency: 1, maxWaiting: { count: 1_000 } })),
      'resilience (signal)': passGate(new Gate({ concurrency: 1 }), { signal: liveSignal }),
      'resilience (maxWait)': passGate(new Gate({ concurrency: 1 }), { maxWait: '1h' }),
    },
  },
  'gate-refused': {
    description: 'Ask a busy gate that refuses at once.',
    expected: 'rejected',
    calls: 1,
    concurrency: 1,
    libraries: {
      resilience: askBusyGate(),
      'resilience (observed)': askBusyGate((): void => {}),
    },
  },
  'signal-auto-reset-queue': {
    description: 'Queue 10,000 waiters on an automatic-reset signal, then set it once for each.',
    expected: VALUE,
    calls: 1,
    concurrency: 10_000,
    libraries: autoResetLibraries,
  },
}
