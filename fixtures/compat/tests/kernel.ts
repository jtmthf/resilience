import {
  AttributeKey,
  compose,
  definePolicy,
  defineTransform,
  keyedIdempotent,
  nonIdempotent,
  operation,
  start,
  success,
  UnsafeRepetitionError,
  type AttemptContext,
  type ExecutionContext,
  type ExecutionHandle,
  type ExecutionRuntime,
  type LifecycleEvent,
  type LifecycleObserver,
  type OperationSemantics,
  type Outcome,
  type OutcomeClassifier,
  type ScopeCancelledEvent,
} from '@resiliencejs/execution'
import { createRecordingObserver } from '@resiliencejs/execution/testing'
import { timeout } from '@resiliencejs/policies'
import { exponential, fullJitter } from '@resiliencejs/schedule'
import { createSeededRandom } from '@resiliencejs/schedule/testing'
import { Deadline, Duration } from '@resiliencejs/time'
import { createVirtualClock, type VirtualClock } from '@resiliencejs/time/testing'

type Cell = string | number | boolean | null
/** Named results of one scenario, each a JSON scalar or nested array. */
export type Outcomes = Readonly<Record<string, Cell | readonly (Cell | readonly Cell[])[]>>

const ns = (value: number) => Duration.nanoseconds(value)
const nowOn = (time: VirtualClock) => Number(time.monotonicNow().nanoseconds)
const region = new AttributeKey<string>('region')

// Seed 0 draws 883 ns first, as in the primitive traversals.
function createRuntime(time: VirtualClock, observer: LifecycleObserver): ExecutionRuntime {
  let ids = 0
  return {
    time,
    random: createSeededRandom(0),
    generateId: () => Symbol(++ids),
    observers: [observer],
  }
}

const remainingOn = ({ deadline }: ExecutionContext) => Number(deadline.remaining()?.nanoseconds)
const label = (id: symbol) => Number(id.description)

function scopeId(event: ScopeCancelledEvent): symbol {
  if (event.scope === 'attempt') return event.attemptId
  return event.scope === 'policy' ? event.policyId : event.operationId
}

function errorOf(outcome: Outcome<unknown>): unknown {
  return outcome.kind === 'success' ? undefined : outcome.error
}

function codeOf(outcome: Outcome<unknown>): string {
  return (errorOf(outcome) as { readonly code: string }).code
}

// Reduce each event to its time, type, subject and what an operator needs from it.
function describeEvent(event: LifecycleEvent): Cell[] {
  const line: Cell[] = [Number(event.at.nanoseconds), event.type]
  switch (event.type) {
    case 'policy.entered':
      return [...line, label(event.policyId), event.policyName]
    case 'policy.exited':
      return [...line, label(event.policyId), event.outcome]
    case 'policy.custom.retrying.delayed':
      return [...line, label(event.policyId), (event.payload as { delay: number }).delay]
    case 'attempt.started':
      return [...line, label(event.attemptId), event.attemptNumber, event.attemptType]
    case 'attempt.settled':
      return [...line, label(event.attemptId), event.outcome, event.late ? 'late' : 'in time']
    case 'repetition.denied':
      return [...line, event.reason]
    case 'scope.cancelled':
      return [...line, label(scopeId(event)), event.scope, event.source]
    case 'operation.settled':
      return [...line, label(event.operationId), event.outcome]
    case 'cleanup.failed':
      return [...line, label('attemptId' in event ? event.attemptId : event.policyId)]
    case 'operation.started':
    case 'operation.quiescent':
      return [...line, label(event.operationId)]
    default:
      throw new Error('Unexpected event ' + event.type)
  }
}

const attemptTimeout = timeout(ns(2000))

const backoff = exponential('1us').jittered(fullJitter()).limit(2)
const retrying = definePolicy({
  name: 'retrying',
  async wrap(context, next) {
    const { runtime, signal } = context
    const driver = backoff.driver(runtime)
    let outcome = await next()
    while (outcome.kind === 'timeout') {
      const decision = driver.next(undefined)
      if (decision.type === 'stop') return outcome
      const delay = Number(decision.delay.nanoseconds)
      context.emitEvent('policy.custom.retrying.delayed', () => ({ delay }))
      await runtime.time.sleep(decision.delay, signal)
      const repeated = await next({ attemptType: 'retry' })
      // Request the attempt without checking first, so the kernel must refuse an unsafe one.
      if (UnsafeRepetitionError.is(errorOf(repeated))) {
        return (await next.waitForOutstanding()) ?? outcome
      }
      outcome = repeated
    }
    return outcome
  },
})

interface Payment {
  readonly semantics?: OperationSemantics
  readonly budget: number
  readonly cancelAt?: number
}

// The first charge ignores cancellation and takes 5000 ns. A second takes 1000 ns.
async function pay(time: VirtualClock, { semantics, budget, cancelAt }: Payment) {
  const recorder = createRecordingObserver()
  const effects: (string | null)[] = []
  const submissions: Cell[][] = []
  const released: Cell[][] = []
  const charge = operation(async (context) => {
    const { number } = context.attempt
    const { semantics: declared } = context.operation
    const key = declared.kind === 'keyed-idempotent' ? declared.key : null
    submissions.push([nowOn(time), remainingOn(context), key])
    // The provider applies each key once, and every request that has none.
    if (key === null || !effects.includes(key)) effects.push(key)
    context.defer(() => {
      released.push([nowOn(time), number])
    })
    await time.sleep(ns(number === 1 ? 5000 : 1000))
    return 'receipt ' + number
  }, semantics ?? nonIdempotent())
  const handle = compose(retrying, compose(attemptTimeout)).start(charge, {
    name: 'charge',
    deadline: Deadline.after(ns(budget), time),
    runtime: createRuntime(time, recorder),
  })
  const reason = { source: 'caller' }
  if (cancelAt !== undefined) time.schedule(ns(cancelAt), () => handle.cancel(reason))
  const outcome = await handle.outcome
  const settledAt = nowOn(time)
  let result: string
  if (outcome.kind === 'success') {
    result = outcome.value
  } else {
    result = outcome.error === reason ? 'caller' : codeOf(outcome)
  }
  const settled = [settledAt, result, handle.outstandingWork]
  await handle.quiescence
  return {
    settled,
    quiescentAt: nowOn(time),
    effects: effects.length,
    submissions,
    released,
    trace: recorder.events.map(describeEvent),
  }
}

// Run directly, the timeout answers at 2000 ns while its work ignores the signal until 5000 ns.
async function abandon(time: VirtualClock) {
  const recorder = createRecordingObserver()
  const released: Cell[][] = []
  const handle = attemptTimeout.start(
    async (context) => {
      context.defer(() => {
        released.push([nowOn(time), context.signal.aborted])
      })
      await time.sleep(ns(5000))
    },
    { runtime: createRuntime(time, recorder) },
  )
  const outcome = await handle.outcome
  const settled = [nowOn(time), codeOf(outcome), handle.outstandingWork]
  await handle.quiescence
  return {
    settled,
    quiescentAt: nowOn(time),
    outstanding: handle.outstandingWork,
    released,
    trace: recorder.events.map(describeEvent),
  }
}

const replicas = definePolicy({
  name: 'replicas',
  wrap: ({ attributes }, next) =>
    Promise.race(
      ['east', 'west'].map((name) =>
        next({ attemptType: 'hedge', attributes: attributes.with(region, name) }),
      ),
    ),
})

type Reply = { readonly status: number }
const overload: OutcomeClassifier = (outcome) =>
  outcome.kind === 'success' &&
  typeof outcome.value === 'object' &&
  outcome.value !== null &&
  'status' in outcome.value &&
  outcome.value.status === 503
    ? { failureCategory: 'overload', healthImpact: 'unhealthy' }
    : undefined

// East is overloaded, so the caller receives a fallback while west and its child still run.
async function recover(time: VirtualClock) {
  const recorder = createRecordingObserver()
  const regions: Cell[][] = []
  const budgets: number[] = []
  const released: Cell[][] = []
  const diagnostics: Cell[][] = []
  const interrupted: Cell[][] = []
  const cleanupError = new Error('disposal failed')
  let child: ExecutionHandle<void> | undefined
  const release = (name: string) => () => {
    released.push([nowOn(time), name])
  }
  const fallback = defineTransform<Reply, Reply | null>({
    name: 'fallback',
    async wrap(context, next) {
      const outcome = await next()
      regions.push(['fallback', context.attributes.get(region) ?? 'unset'])
      return outcome.classification.failureCategory === 'overload' ? success(null) : outcome
    },
  })
  const enter = (context: ExecutionContext) => {
    const regionName = context.attributes.get(region) ?? 'unset'
    regions.push([context.operation.name ?? 'unset', regionName])
    budgets.push(remainingOn(context))
    return regionName
  }
  const handle = compose(fallback, replicas).start(
    async (context: AttemptContext) => {
      const regionName = enter(context)
      context.defer(release(regionName + ' pool'))
      if (regionName === 'east') {
        await time.sleep(ns(100))
        return { status: 503 }
      }
      context.use({
        [Symbol.dispose]() {
          released.push([nowOn(time), 'west connection'])
          throw cleanupError
        },
      })
      context.onCancel(() => {
        interrupted.push([nowOn(time), regionName])
      })
      child = start(
        async (nested) => {
          enter(nested)
          nested.defer(release('child'))
          await time.sleep(ns(400))
        },
        { name: 'child', parent: context, deadline: Deadline.after(ns(5000), time) },
      )
      await time.sleep(ns(300))
      return { status: 200 }
    },
    {
      name: 'lookup',
      semantics: { kind: 'read-only' },
      classifiers: [overload],
      deadline: Deadline.after(ns(1000), time),
      runtime: createRuntime(time, recorder),
      onDiagnostic: ({ type, error }) => diagnostics.push([type, error === cleanupError]),
    },
  )
  const outcome = await handle.outcome
  const settled = [
    nowOn(time),
    outcome.kind,
    outcome.kind === 'success' && outcome.value === null,
    handle.outstandingWork,
  ]
  if (child === undefined) throw new Error('Expected the west replica to start a child')
  const childOutcome = await child.outcome
  const childSettled = [nowOn(time), childOutcome.kind, codeOf(childOutcome)]
  await handle.quiescence
  const { events } = recorder
  return {
    settled,
    childSettled,
    quiescentAt: nowOn(time),
    regions,
    budgets,
    interrupted,
    released,
    diagnostics,
    classified: events
      .filter((event) => event.type === 'attempt.settled' || event.type === 'operation.settled')
      .map(({ classification, ...event }) => [
        event.type,
        label(event.type === 'attempt.settled' ? event.attemptId : event.operationId),
        classification.healthImpact,
        classification.failureCategory ?? 'none',
        classification.completionCertainty,
      ]),
    disclosed: events.filter((event) =>
      ['value', 'error', 'attributes'].some((field) => field in event),
    ).length,
    trace: events.map(describeEvent),
  }
}

async function runScenarios(time: VirtualClock) {
  const [repeated, waited, expired, cancelled, abandoned, recovered] = await Promise.all([
    pay(time, {
      semantics: keyedIdempotent('order-1', { concurrencySafe: true }),
      budget: 9000,
    }),
    pay(time, { budget: 9000 }),
    pay(time, { budget: 4000 }),
    pay(time, { budget: 9000, cancelAt: 1000 }),
    abandon(time),
    recover(time),
  ])
  return { repeated, waited, expired, cancelled, abandoned, recovered }
}

type Scenario = 'repeated' | 'waited' | 'expired' | 'cancelled' | 'abandoned' | 'recovered'

/** Runs independent replays concurrently on one virtual clock. */
export async function replayKernel(count: number): Promise<Record<Scenario, Outcomes>[]> {
  const time = createVirtualClock()
  const end = time.monotonicNow().add(ns(5000))
  const replays = Promise.all(Array.from({ length: count }, () => runScenarios(time)))
  await time.advanceToAsync(end)
  // Work ends at 5000 ns, before a leaked deadline could fire and hide itself.
  if (time.pendingTimerCount !== 0) {
    throw new Error(`Kernel replay left ${time.pendingTimerCount} timers pending`)
  }
  return replays
}

const firstAttempt = [
  [0, 'operation.started', 1],
  [0, 'policy.entered', 2, 'retrying'],
  [0, 'policy.entered', 3, 'timeout'],
  [0, 'attempt.started', 4, 1, 'initial'],
]
const delayedRetry = [
  ...firstAttempt,
  [2000, 'scope.cancelled', 4, 'attempt', 'deadline'],
  [2000, 'policy.exited', 3, 'timeout'],
  [2000, 'policy.custom.retrying.delayed', 2, 883],
  [2883, 'policy.entered', 5, 'timeout'],
]
const refusedRetry = [
  ...delayedRetry,
  [2883, 'repetition.denied', 'unsafe-overlap'],
  [2883, 'policy.exited', 5, 'rejected'],
]

export const expectedReplay: Readonly<Record<Scenario, Outcomes>> = {
  // The key makes overlap safe. The first attempt settles late with one effect in total.
  repeated: {
    settled: [3883, 'receipt 2', 1],
    quiescentAt: 5000,
    effects: 1,
    submissions: [
      [0, 2000, 'order-1'],
      [2883, 2000, 'order-1'],
    ],
    released: [
      [3883, 2],
      [5000, 1],
    ],
    trace: [
      ...delayedRetry,
      [2883, 'attempt.started', 6, 2, 'retry'],
      [3883, 'attempt.settled', 6, 'success', 'in time'],
      [3883, 'policy.exited', 5, 'success'],
      [3883, 'policy.exited', 2, 'success'],
      [3883, 'operation.settled', 1, 'success'],
      [5000, 'attempt.settled', 4, 'success', 'late'],
      [5000, 'operation.quiescent', 1],
    ],
  },
  // Undeclared work cannot repeat, so the policy accepts the outstanding attempt's result.
  waited: {
    settled: [5000, 'receipt 1', 0],
    quiescentAt: 5000,
    effects: 1,
    submissions: [[0, 2000, null]],
    released: [[5000, 1]],
    trace: [
      ...refusedRetry,
      [5000, 'attempt.settled', 4, 'success', 'in time'],
      [5000, 'policy.exited', 2, 'success'],
      [5000, 'operation.settled', 1, 'success'],
      [5000, 'operation.quiescent', 1],
    ],
  },
  expired: {
    settled: [4000, 'ERR_DEADLINE_EXCEEDED', 1],
    quiescentAt: 5000,
    effects: 1,
    submissions: [[0, 2000, null]],
    released: [[5000, 1]],
    trace: [
      ...refusedRetry,
      [4000, 'scope.cancelled', 2, 'policy', 'deadline'],
      [4000, 'scope.cancelled', 1, 'operation', 'deadline'],
      [4000, 'operation.settled', 1, 'timeout'],
      [4000, 'policy.exited', 2, 'timeout'],
      [5000, 'attempt.settled', 4, 'success', 'late'],
      [5000, 'operation.quiescent', 1],
    ],
  },
  cancelled: {
    settled: [1000, 'caller', 1],
    quiescentAt: 5000,
    effects: 1,
    submissions: [[0, 2000, null]],
    released: [[5000, 1]],
    trace: [
      ...firstAttempt,
      [1000, 'scope.cancelled', 4, 'attempt', 'explicit'],
      [1000, 'scope.cancelled', 3, 'policy', 'explicit'],
      [1000, 'scope.cancelled', 2, 'policy', 'explicit'],
      [1000, 'scope.cancelled', 1, 'operation', 'explicit'],
      [1000, 'operation.settled', 1, 'cancelled'],
      [1000, 'policy.exited', 3, 'cancelled'],
      [1000, 'policy.exited', 2, 'cancelled'],
      [5000, 'attempt.settled', 4, 'success', 'late'],
      [5000, 'operation.quiescent', 1],
    ],
  },
  abandoned: {
    settled: [2000, 'ERR_DEADLINE_EXCEEDED', 1],
    quiescentAt: 5000,
    outstanding: 0,
    released: [[5000, true]],
    trace: [
      [0, 'operation.started', 1],
      [0, 'policy.entered', 2, 'timeout'],
      [0, 'attempt.started', 3, 1, 'initial'],
      [2000, 'scope.cancelled', 3, 'attempt', 'deadline'],
      [2000, 'policy.exited', 2, 'timeout'],
      [2000, 'operation.settled', 1, 'timeout'],
      [5000, 'attempt.settled', 3, 'success', 'late'],
      [5000, 'operation.quiescent', 1],
    ],
  },
  recovered: {
    // The fallback supplied null while west and its child were both outstanding.
    settled: [100, 'success', true, 2],
    childSettled: [100, 'cancelled', 'ERR_CANCELLED'],
    quiescentAt: 400,
    regions: [
      ['lookup', 'east'],
      ['lookup', 'west'],
      ['child', 'west'],
      ['fallback', 'unset'],
    ],
    // The child asked for 5000 ns and received its parent's remaining budget.
    budgets: [1000, 1000, 1000],
    interrupted: [[100, 'west']],
    released: [
      [100, 'east pool'],
      [400, 'child'],
      [400, 'west connection'],
      [400, 'west pool'],
    ],
    diagnostics: [['cleanup.failed', true]],
    // The fallback's success neither erases east's failure nor reports recovery.
    classified: [
      ['attempt.settled', 4, 'unhealthy', 'overload', 'unknown'],
      ['operation.settled', 6, 'neutral', 'cancelled', 'unknown'],
      ['operation.settled', 1, 'neutral', 'none', 'unknown'],
      ['attempt.settled', 5, 'healthy', 'none', 'completed'],
      ['attempt.settled', 7, 'healthy', 'none', 'completed'],
    ],
    disclosed: 0,
    trace: [
      [0, 'operation.started', 1],
      [0, 'policy.entered', 2, 'fallback'],
      [0, 'policy.entered', 3, 'replicas'],
      [0, 'attempt.started', 4, 1, 'hedge'],
      [0, 'attempt.started', 5, 2, 'hedge'],
      [0, 'operation.started', 6],
      [0, 'attempt.started', 7, 1, 'initial'],
      [100, 'attempt.settled', 4, 'success', 'in time'],
      [100, 'scope.cancelled', 7, 'attempt', 'explicit'],
      [100, 'scope.cancelled', 6, 'operation', 'explicit'],
      [100, 'scope.cancelled', 5, 'attempt', 'explicit'],
      [100, 'policy.exited', 3, 'success'],
      // The exit cancels west and its child before the outer layers settle.
      [100, 'operation.settled', 6, 'cancelled'],
      [100, 'policy.exited', 2, 'success'],
      [100, 'operation.settled', 1, 'success'],
      [300, 'attempt.settled', 5, 'success', 'late'],
      [400, 'attempt.settled', 7, 'success', 'late'],
      [400, 'operation.quiescent', 6],
      [400, 'cleanup.failed', 5],
      [400, 'operation.quiescent', 1],
    ],
  },
}
