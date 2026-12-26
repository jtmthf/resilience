import {
  AttributeKey,
  compose,
  definePolicy,
  defineTransform,
  start,
  success,
  UnsafeRepetitionError,
} from '@resilience/execution'
import { createRecordingObserver } from '@resilience/execution/testing'
import { exponential, fullJitter } from '@resilience/schedule'
import { createSeededRandom } from '@resilience/schedule/testing'
import { Deadline, Duration } from '@resilience/time'
import { createVirtualClock } from '@resilience/time/testing'

const ns = Duration.nanoseconds
const nowOn = (time) => Number(time.monotonicNow().nanoseconds)
const region = new AttributeKey('region')

// Seed 0 draws 883 ns first, as in the primitive traversals.
function createRuntime(time, observer) {
  let ids = 0
  return {
    time,
    random: createSeededRandom(0),
    generateId: () => Symbol(++ids),
    observers: [observer],
  }
}

const label = (id) => Number(id.description)

// Reduce each event to its time, type, subject and what an operator needs from it.
function describeEvent(event) {
  const line = [Number(event.at.nanoseconds), event.type]
  switch (event.type) {
    case 'policy.entered':
      return [...line, label(event.policyId), event.policyName]
    case 'policy.exited':
      return [...line, label(event.policyId), event.outcome]
    case 'policy.custom.retrying.delayed':
      return [...line, label(event.policyId), event.payload.delay]
    case 'attempt.started':
      return [...line, label(event.attemptId), event.attemptNumber, event.attemptType]
    case 'attempt.settled':
      return [...line, label(event.attemptId), event.outcome, event.late ? 'late' : 'in time']
    case 'repetition.denied':
      return [...line, event.reason]
    case 'scope.cancelled':
      return [
        ...line,
        label(event.attemptId ?? event.policyId ?? event.operationId),
        event.scope,
        event.source,
      ]
    case 'operation.settled':
      return [...line, label(event.operationId), event.outcome]
    case 'cleanup.failed':
      return [...line, label(event.attemptId)]
    default:
      return [...line, label(event.operationId)]
  }
}

const attemptBudget = definePolicy({
  name: 'attempt budget',
  wrap: ({ runtime }, next) => next({ deadline: Deadline.after(ns(2000), runtime.time) }),
})

const backoff = exponential(ns(1000)).jittered(fullJitter()).limit(2)
const retrying = definePolicy({
  name: 'retrying',
  async wrap({ emitEvent, runtime, signal }, next) {
    const driver = backoff.driver(runtime)
    let outcome = await next()
    while (outcome.kind === 'timeout') {
      const decision = driver.next()
      if (decision.type === 'stop') return outcome
      const delay = Number(decision.delay.nanoseconds)
      emitEvent('policy.custom.retrying.delayed', () => ({ delay }))
      await runtime.time.sleep(decision.delay, signal)
      const repeated = await next({ attemptType: 'retry' })
      // Request the attempt without checking first, so the kernel must refuse an unsafe one.
      if (UnsafeRepetitionError.is(repeated.error)) {
        return (await next.waitForOutstanding()) ?? outcome
      }
      outcome = repeated
    }
    return outcome
  },
})

// The first charge ignores cancellation and takes 5000 ns. A second takes 1000 ns.
async function pay(time, { semantics, budget, cancelAt }) {
  const recorder = createRecordingObserver()
  const effects = []
  const submissions = []
  const released = []
  const handle = compose(retrying, compose(attemptBudget)).start(
    async (context) => {
      const { number } = context.attempt
      const { key = null } = context.operation.semantics
      submissions.push([nowOn(time), Number(context.deadline.remaining().nanoseconds), key])
      // The provider applies each key once, and every request that has none.
      if (key === null || !effects.includes(key)) effects.push(key)
      context.defer(() => {
        released.push([nowOn(time), number])
      })
      await time.sleep(ns(number === 1 ? 5000 : 1000))
      return 'receipt ' + number
    },
    {
      name: 'charge',
      semantics,
      deadline: Deadline.after(ns(budget), time),
      runtime: createRuntime(time, recorder),
    },
  )
  const reason = { source: 'caller' }
  if (cancelAt !== undefined) time.schedule(ns(cancelAt), () => handle.cancel(reason))
  const outcome = await handle.outcome
  let settledValue
  if (outcome.kind === 'success') settledValue = outcome.value
  else if (outcome.error === reason) settledValue = 'caller'
  else settledValue = outcome.error.code
  const settled = [nowOn(time), settledValue, handle.outstandingWork]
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

const replicas = definePolicy({
  name: 'replicas',
  wrap: ({ attributes }, next) =>
    Promise.race(
      ['east', 'west'].map((name) =>
        next({ attemptType: 'hedge', attributes: attributes.with(region, name) }),
      ),
    ),
})

const overload = (outcome) =>
  outcome.kind === 'success' && outcome.value?.status === 503
    ? { failureCategory: 'overload', healthImpact: 'unhealthy' }
    : undefined

// East is overloaded, so the caller receives a fallback while west and its child still run.
async function recover(time) {
  const recorder = createRecordingObserver()
  const regions = []
  const budgets = []
  const released = []
  const diagnostics = []
  const interrupted = []
  const cleanupError = new Error('disposal failed')
  let child
  const release = (name) => () => {
    released.push([nowOn(time), name])
  }
  const fallback = defineTransform({
    name: 'fallback',
    async wrap(context, next) {
      const outcome = await next()
      regions.push(['fallback', context.attributes.get(region) ?? 'unset'])
      return outcome.classification.failureCategory === 'overload' ? success(null) : outcome
    },
  })
  const enter = (context) => {
    const regionName = context.attributes.get(region)
    regions.push([context.operation.name, regionName])
    budgets.push(Number(context.deadline.remaining().nanoseconds))
    return regionName
  }
  const handle = compose(fallback, replicas).start(
    async (context) => {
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
  const settled = [nowOn(time), outcome.kind, outcome.value === null, handle.outstandingWork]
  const childOutcome = await child.outcome
  const childSettled = [nowOn(time), childOutcome.kind, childOutcome.error.code]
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
      .filter(({ type }) => type === 'attempt.settled' || type === 'operation.settled')
      .map(({ type, attemptId, operationId, classification }) => [
        type,
        label(attemptId ?? operationId),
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

async function runScenarios(time) {
  const [repeated, waited, expired, cancelled, recovered] = await Promise.all([
    pay(time, {
      semantics: { kind: 'keyed-idempotent', key: 'order-1', concurrencySafe: true },
      budget: 9000,
    }),
    pay(time, { budget: 9000 }),
    pay(time, { budget: 4000 }),
    pay(time, { budget: 9000, cancelAt: 1000 }),
    recover(time),
  ])
  return { repeated, waited, expired, cancelled, recovered }
}

/** Runs independent replays concurrently on one virtual clock. */
export async function replayKernel(count) {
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
  [0, 'policy.entered', 3, 'attempt budget'],
  [0, 'attempt.started', 4, 1, 'initial'],
]
const delayedRetry = [
  ...firstAttempt,
  [2000, 'scope.cancelled', 4, 'attempt', 'deadline'],
  [2000, 'policy.exited', 3, 'timeout'],
  [2000, 'policy.custom.retrying.delayed', 2, 883],
  [2883, 'policy.entered', 5, 'attempt budget'],
]
const refusedRetry = [
  ...delayedRetry,
  [2883, 'repetition.denied', 'unsafe-overlap'],
  [2883, 'policy.exited', 5, 'rejected'],
]

export const expectedReplay = {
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
