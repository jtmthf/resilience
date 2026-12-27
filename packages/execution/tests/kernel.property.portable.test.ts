import {
  array,
  assert,
  constantFrom,
  integer,
  option,
  property,
  record,
  type Arbitrary,
} from 'fast-check'
import { describe, expect, it } from '@fixture/test-runner'
import { Deadline, Duration } from '@resiliencejs/time'
import { createVirtualClock } from '@resiliencejs/time/testing'
import {
  compose,
  definePolicy,
  type CompletionCertainty,
  type LifecycleEvent,
  type LifecycleObserver,
  type OperationSemantics,
  type OutcomeClassifier,
} from '../src/index.js'
import { createRecordingObserver } from '../src/testing.js'

const ms = (value: number) => Duration.milliseconds(value)
const optional = <T>(value: Arbitrary<T>) => option(value, { nil: undefined })

const refused = new Error('no effect')
const lost = new Error('response lost')

const scenario = record({
  semantics: constantFrom<OperationSemantics>(
    { kind: 'read-only' },
    { kind: 'idempotent' },
    { kind: 'idempotent', concurrencySafe: true },
    { kind: 'keyed-idempotent', key: 'payment-1' },
    { kind: 'non-idempotent' },
  ),
  // When the policy makes each call, and the budget it gives that call.
  calls: array(
    record({ at: integer({ min: 0, max: 8 }), budget: optional(integer({ min: 1, max: 6 })) }),
    {
      minLength: 1,
      maxLength: 5,
    },
  ),
  // How each attempt behaves, by number. All of them ignore cancellation.
  attempts: array(
    record({
      duration: integer({ min: 0, max: 8 }),
      result: constantFrom<'success' | 'refused' | 'lost'>('success', 'refused', 'lost'),
    }),
    { minLength: 5, maxLength: 5 },
  ),
  deadline: optional(integer({ min: 1, max: 16 })),
  cancelAt: optional(integer({ min: 0, max: 16 })),
  // Aborts some microtasks after an event, which reaches the turns between an answer and
  // settlement. The virtual clock runs those turns between timers, so `cancelAt` never does.
  abortAfter: optional(
    record({ sequence: integer({ min: 1, max: 16 }), turns: integer({ min: 0, max: 8 }) }),
  ),
})
type Scenario = typeof scenario extends Arbitrary<infer Value> ? Value : never

const classifier: OutcomeClassifier = (outcome) =>
  outcome.kind === 'failure' && outcome.error === refused
    ? { completionCertainty: 'not-completed' }
    : {}

const passThrough = definePolicy({ name: 'pass-through', wrap: (_context, next) => next() })

async function run({ semantics, calls, attempts, deadline, cancelAt, abortAfter }: Scenario) {
  const time = createVirtualClock()
  const recorder = createRecordingObserver()
  let ids = 0
  let running = 0
  let mostRunning = 0
  const concurrent = definePolicy({
    name: 'concurrent',
    async wrap({ signal }, next) {
      const outcomes = await Promise.all(
        calls.map(async ({ at, budget }) => {
          if (at > 0) await time.sleep(ms(at), signal)
          return next(budget === undefined ? {} : { deadline: Deadline.after(ms(budget), time) })
        }),
      )
      const last = outcomes.at(-1)
      if (!last) throw new Error('Expected at least one call')
      return last
    },
  })
  const controller = new AbortController()
  const abortIn = async (turns: number) => {
    for (let turn = 0; turn < turns; turn++) await Promise.resolve()
    controller.abort('stop')
  }
  const aborter: LifecycleObserver = {
    onEvent({ sequence }) {
      if (sequence === abortAfter?.sequence) void abortIn(abortAfter.turns)
    },
  }
  const handle = compose(passThrough, concurrent, passThrough).start(
    async ({ attempt }) => {
      const plan = attempts[attempt.number - 1]
      if (!plan) throw new Error('Unexpected attempt')
      mostRunning = Math.max(mostRunning, ++running)
      try {
        if (plan.duration > 0) await time.sleep(ms(plan.duration))
        if (plan.result === 'success') return 'paid'
        throw plan.result === 'refused' ? refused : lost
      } finally {
        running--
      }
    },
    {
      semantics,
      classifiers: [classifier],
      deadline: deadline === undefined ? undefined : Deadline.after(ms(deadline), time),
      signal: controller.signal,
      observers: [recorder, aborter],
      runtime: { time, generateId: () => Symbol(++ids) },
    },
  )
  if (cancelAt !== undefined) time.schedule(ms(cancelAt), () => handle.cancel('stop'))
  await time.advanceByAsync(ms(64))
  await handle.quiescence
  const outcome = await handle.outcome
  return { events: recorder.events, mostRunning, outcome, pendingTimers: time.pendingTimerCount }
}

/** Matchers cannot see the private state of times, and each run has its own symbols. */
function comparable(events: readonly LifecycleEvent[]): unknown[] {
  return events.map((event) =>
    Object.entries(event).map(([key, value]: [string, unknown]) => {
      let comparableValue = value
      if (typeof value === 'symbol') {
        comparableValue = value.description
      } else if (value !== null && typeof value === 'object' && 'nanoseconds' in value) {
        comparableValue = value.nanoseconds
      } else if (key === 'wallTime') {
        comparableValue = 'wall'
      }
      return [key, comparableValue]
    }),
  )
}

function cancellationScopeKey(
  event: Extract<LifecycleEvent, { type: 'scope.cancelled' }>,
): symbol | 'operation' {
  if (event.scope === 'attempt') return event.attemptId
  if (event.scope === 'policy') return event.policyId
  return 'operation'
}

describe('Kernel properties', () => {
  it('replays every scenario identically', async () => {
    await assert(
      property(scenario, async (input) => {
        const [first, second] = [await run(input), await run(input)]
        expect(comparable(second.events)).toEqual(comparable(first.events))
        expect(second.outcome.kind).toBe(first.outcome.kind)
      }),
    )
  })

  it('orders events and pairs every start with one end', async () => {
    await assert(
      property(scenario, async (input) => {
        const { events, pendingTimers } = await run(input)
        expect(pendingTimers).toBe(0)
        expect(events.map(({ sequence }) => sequence)).toEqual(events.map((_, index) => index + 1))
        expect(events[0]?.type).toBe('operation.started')
        expect(events.at(-1)?.type).toBe('operation.quiescent')

        const open = new Set<symbol | 'operation'>(['operation'])
        const cancelled = new Set<symbol | 'operation'>()
        let now = 0n
        let attempts = 0
        for (const event of events) {
          expect(event.at.nanoseconds >= now).toBe(true)
          now = event.at.nanoseconds
          switch (event.type) {
            case 'policy.entered':
              open.add(event.policyId)
              break
            case 'policy.exited':
              expect(open.delete(event.policyId)).toBe(true)
              break
            case 'attempt.started':
              expect(event.attemptNumber).toBe(++attempts)
              open.add(event.attemptId)
              break
            case 'attempt.settled':
              expect(open.delete(event.attemptId)).toBe(true)
              expect(event.late).toBe(!open.has('operation'))
              break
            case 'scope.cancelled': {
              const scopeKey = cancellationScopeKey(event)
              // Only a running scope can be cancelled, and only once.
              expect(open.has(scopeKey)).toBe(true)
              expect(cancelled.has(scopeKey)).toBe(false)
              cancelled.add(scopeKey)
              break
            }
            case 'operation.settled':
              expect(open.delete('operation')).toBe(true)
              break
            case 'cleanup.failed':
            case 'operation.quiescent':
            case 'operation.started':
            case 'repetition.denied':
              break
            default:
          }
        }
        expect(open.size).toBe(0)
      }),
    )
  })

  it('admits exactly the repetitions that the declared semantics allow', async () => {
    await assert(
      property(scenario, async (input) => {
        const { events, mostRunning } = await run(input)
        const { semantics } = input
        const overlaps =
          semantics.kind === 'read-only' ||
          (semantics.kind !== 'non-idempotent' && semantics.concurrencySafe === true)
        if (!overlaps) expect(mostRunning <= 1).toBe(true)

        // Undefined while the attempt is outstanding.
        const evidence = new Map<symbol, CompletionCertainty | undefined>()
        const isSafe = () => {
          const earlier = [...evidence.values()]
          if (semantics.kind === 'non-idempotent') {
            return earlier.every((certainty) => certainty === 'not-completed')
          }
          return overlaps || !earlier.includes(undefined)
        }
        for (const event of events) {
          if (event.type === 'attempt.started') {
            expect(isSafe()).toBe(true)
            evidence.set(event.attemptId, undefined)
          }
          if (event.type === 'repetition.denied') expect(isSafe()).toBe(false)
          if (event.type === 'attempt.settled') {
            evidence.set(event.attemptId, event.classification.completionCertainty)
          }
        }
      }),
    )
  })

  it('settles an interrupted operation only as that interruption', async () => {
    await assert(
      property(scenario, async (input) => {
        const { events, outcome } = await run(input)
        const settledAt = events.findIndex(({ type }) => type === 'operation.settled')
        for (const event of events.slice(0, settledAt)) {
          if (event.type !== 'scope.cancelled' || event.scope !== 'operation') continue
          expect(outcome.kind).toBe(event.source === 'deadline' ? 'timeout' : 'cancelled')
        }
      }),
      // Few scenarios abort in the turns just before settlement.
      { numRuns: 1000 },
    )
  })

  it('never reports that an operation had no effect while an attempt might have', async () => {
    await assert(
      property(scenario, async (input) => {
        const { events } = await run(input)
        const evidence = new Map<symbol, CompletionCertainty>()
        for (const event of events) {
          if (event.type === 'attempt.started') evidence.set(event.attemptId, 'unknown')
          if (event.type === 'attempt.settled') {
            evidence.set(event.attemptId, event.classification.completionCertainty)
          }
          if (event.type !== 'operation.settled') continue
          if (event.classification.completionCertainty !== 'not-completed') continue
          expect([...evidence.values()].every((value) => value === 'not-completed')).toBe(true)
        }
      }),
    )
  })
})
