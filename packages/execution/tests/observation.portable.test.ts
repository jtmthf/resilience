import { describe, expect, it } from '@fixture/test-runner'
import { Deadline, Duration, WallClockInstant, type TimeSource } from '@resiliencejs/time'
import { createVirtualClock } from '@resiliencejs/time/testing'
import {
  AttributeKey,
  Attributes,
  compose,
  definePolicy,
  execute,
  executeOutcome,
  failure,
  start as startOperation,
  type AttemptStartedEvent,
  type ExecutionDiagnostic,
  type LifecycleEvent,
  type LifecycleObserver,
  type PolicyContext,
  type PolicyEvent,
  type PolicyExitedEvent,
} from '../src/index.js'
import { createRecordingObserver } from '../src/testing.js'

const wall = WallClockInstant.fromEpochNanoseconds(1_000n)

const [operationId, attemptId] = [Symbol('operation'), Symbol('attempt')]
const attemptFields = { operationId, attemptId, attemptNumber: 1, attemptType: 'initial' }
const successClassification = {
  retryability: 'non-retryable',
  healthImpact: 'healthy',
  completionCertainty: 'completed',
} as const
const failureClassification = {
  retryability: 'unknown',
  healthImpact: 'unknown',
  failureCategory: 'unknown',
  completionCertainty: 'unknown',
} as const

/** Supplies one operation with the same identities and timings on every run. */
function createRuntime(ids: readonly symbol[] = [operationId, attemptId]) {
  const remaining = [...ids]
  return {
    time: createVirtualClock({ wall }),
    generateId() {
      const id = remaining.shift()
      if (!id) throw new Error('Unexpected ID request')
      return id
    },
  }
}

/** Reads instants and Durations as nanoseconds, because matchers cannot see their private state. */
function trace(events: readonly LifecycleEvent[]): unknown[] {
  return events.map((event) => ({
    ...event,
    at: event.at.nanoseconds,
    ...('duration' in event ? { duration: event.duration.nanoseconds } : {}),
    ...(event.wallTime ? { wallTime: event.wallTime.epochNanoseconds } : {}),
  }))
}

for (const [name, runner] of [
  ['standalone', { execute, executeOutcome }],
  ['empty pipeline', compose()],
] as const) {
  describe(`${name} observation`, () => {
    it('replays the lifecycle of a successful operation', async () => {
      const run = async () => {
        const runtime = createRuntime()
        const recorder = createRecordingObserver()
        const value = await runner.execute(
          async () => {
            await Promise.resolve()
            runtime.time.advanceBy(Duration.nanoseconds(5n))
            return 'private value'
          },
          { runtime, observers: [recorder] },
        )
        expect(value).toBe('private value')
        return trace(recorder.events)
      }
      const expected = [
        { type: 'operation.started', operationId, sequence: 1, at: 0n, wallTime: 1_000n },
        { type: 'attempt.started', ...attemptFields, sequence: 2, at: 0n },
        {
          type: 'attempt.settled',
          late: false,
          ...attemptFields,
          sequence: 3,
          at: 5n,
          outcome: 'success',
          duration: 5n,
          classification: successClassification,
        },
        {
          type: 'operation.settled',
          operationId,
          sequence: 4,
          at: 5n,
          outcome: 'success',
          duration: 5n,
          classification: successClassification,
        },
        { type: 'operation.quiescent', operationId, sequence: 5, at: 5n },
      ]
      expect(await run()).toEqual(expected)
      expect(await run()).toEqual(expected)
    })

    it('summarizes a failure without its error and rethrows the original', async () => {
      const error = new Error('card 4242 declined')
      for (const work of [
        () => {
          throw error
        },
        () => Promise.reject(error),
      ]) {
        const recorder = createRecordingObserver()
        const options = { runtime: createRuntime(), observers: [recorder] }
        await expect(runner.execute(work, options)).rejects.toBe(error)
        const settled = {
          at: 0n,
          outcome: 'failure',
          duration: 0n,
          classification: failureClassification,
        }
        expect(trace(recorder.events)).toEqual([
          { type: 'operation.started', operationId, sequence: 1, at: 0n, wallTime: 1_000n },
          { type: 'attempt.started', ...attemptFields, sequence: 2, at: 0n },
          { type: 'attempt.settled', late: false, ...attemptFields, sequence: 3, ...settled },
          { type: 'operation.settled', operationId, sequence: 4, ...settled },
          { type: 'operation.quiescent', operationId, sequence: 5, at: 0n },
        ])
      }
    })

    it('isolates broken observers from the others and from the outcome', async () => {
      const before = createRecordingObserver()
      const after = createRecordingObserver()
      let failures = 0
      const broken: LifecycleObserver[] = [
        {
          onEvent() {
            failures++
            throw new Error('broken observer')
          },
        },
        {
          onEvent(event) {
            failures++
            Object.assign(event, { sequence: 0 })
          },
        },
        {
          get onEvent(): LifecycleObserver['onEvent'] {
            failures++
            throw new Error('broken accessor')
          },
        },
      ]
      const observers = [before, ...broken, after]
      expect(await runner.execute(() => 'paid', { observers })).toBe('paid')
      const error = new Error('offline')
      const outcome = await runner.executeOutcome(() => Promise.reject(error), { observers })
      expect(outcome).toEqual({
        kind: 'failure',
        failureSource: 'application',
        error,
        classification: failureClassification,
      })
      expect(failures).toBe(30)
      expect(before.events.length).toBe(10)
      expect(after.events).toEqual(before.events)
    })

    it('contains the rejection of an asynchronous observer without waiting for it', async () => {
      const recorder = createRecordingObserver()
      const observers = [{ onEvent: () => Promise.reject(new Error('export failed')) }, recorder]
      expect(await runner.execute(() => 'paid', { observers })).toBe('paid')
      const stalled = [{ onEvent: () => new Promise<void>(() => {}) }, recorder]
      expect(await runner.execute(() => 'paid', { observers: stalled })).toBe('paid')
      expect(recorder.events.length).toBe(10)
    })
  })
}

/** Counts readings, so tests can prove which ones an execution takes. */
function createCountingRuntime() {
  const source = createVirtualClock({ wall })
  const readings = { monotonic: 0, wall: 0 }
  const time: TimeSource = {
    ...source,
    monotonicNow() {
      readings.monotonic++
      return source.monotonicNow()
    },
    wallNow() {
      readings.wall++
      return source.wallNow()
    },
  }
  return { runtime: { time }, readings }
}

describe('event-only clock readings', () => {
  it('are skipped without an observer', async () => {
    for (const options of [{}, { observers: [] }]) {
      const { runtime, readings } = createCountingRuntime()
      await execute(() => 'value', { runtime, ...options, wallTimeOnEveryEvent: true })
      // The attempt context alone needs the two start times.
      expect(readings).toEqual({ monotonic: 2, wall: 0 })
    }
  })

  it('anchor an observed operation to the wall clock once', async () => {
    const { runtime, readings } = createCountingRuntime()
    const recorder = createRecordingObserver()
    await execute(() => 'value', { runtime, observers: [recorder, createRecordingObserver()] })
    expect(readings).toEqual({ monotonic: 5, wall: 1 })
    expect(recorder.events.filter((event) => 'wallTime' in event).length).toBe(1)
  })

  it('add one wall-clock reading per event on request', async () => {
    const { runtime, readings } = createCountingRuntime()
    const recorder = createRecordingObserver()
    await execute(() => 'value', { runtime, observers: [recorder], wallTimeOnEveryEvent: true })
    expect(readings).toEqual({ monotonic: 5, wall: 5 })
    expect(recorder.events.map((event) => event.wallTime?.epochNanoseconds)).toEqual([
      1_000n,
      1_000n,
      1_000n,
      1_000n,
      1_000n,
    ])
  })

  it('cannot replace the outcome when they fail', async () => {
    const source = createVirtualClock({ wall })
    let working = true
    const time: TimeSource = {
      ...source,
      monotonicNow() {
        if (!working) throw new Error('broken clock')
        return source.monotonicNow()
      },
      wallNow() {
        throw new Error('broken wall clock')
      },
    }
    const work = () => {
      working = false
      return 'paid'
    }
    expect(await execute(work, { runtime: { time }, observers: [createRecordingObserver()] })).toBe(
      'paid',
    )
  })
})

describe('policy invocation correlation', () => {
  it('correlates policy entry and exit with a dedicated policy identity', async () => {
    const policyId = Symbol('policy')
    const recorder = createRecordingObserver()
    const audit = definePolicy({
      name: 'audit',
      wrap: (_context, next) => next(),
    })
    await compose(audit).execute(() => 'paid', {
      runtime: createRuntime([operationId, policyId, attemptId]),
      observers: [recorder],
      name: 'checkout',
      dependency: 'payments',
    })
    expect(recorder.events.map((event) => event.type)).toEqual([
      'operation.started',
      'policy.entered',
      'attempt.started',
      'attempt.settled',
      'policy.exited',
      'operation.settled',
      'operation.quiescent',
    ])
    const policyEvents = recorder.events.filter(
      (event) => event.type === 'policy.entered' || event.type === 'policy.exited',
    )
    expect(policyEvents).toHaveLength(2)
    expect(
      policyEvents.map((event) => ({
        type: event.type,
        policyId: event.policyId,
        policyName: event.policyName,
        operationId: event.operationId,
        operationName: event.operationName,
        dependency: event.dependency,
      })),
    ).toEqual(
      ['policy.entered', 'policy.exited'].map((type) => ({
        type,
        policyId,
        policyName: 'audit',
        operationId,
        operationName: 'checkout',
        dependency: 'payments',
      })),
    )
    for (const event of policyEvents) {
      expect(event.policyId).not.toBe(operationId)
      expect(event.policyId).not.toBe(attemptId)
    }
  })
})

describe('policy exit summaries', () => {
  it('summarizes a policy invocation even when policy.entered is filtered out', async () => {
    const testOperationId = Symbol('operation')
    const policyId = Symbol('policy')
    const testAttemptId = Symbol('attempt')
    const runtime = createRuntime([testOperationId, policyId, testAttemptId])
    const received: PolicyExitedEvent[] = []
    const observer: LifecycleObserver<PolicyExitedEvent> = {
      types: ['policy.exited'],
      onEvent(event) {
        received.push(event)
      },
    }
    const audit = definePolicy({
      name: 'audit',
      async wrap(_context, next) {
        runtime.time.advanceBy(Duration.nanoseconds(2n))
        const result = await next()
        runtime.time.advanceBy(Duration.nanoseconds(3n))
        return result
      },
    })

    const result = await compose(audit).execute(() => 'paid', {
      runtime,
      observers: [observer],
    })

    expect(result).toBe('paid')
    expect(received).toHaveLength(1)
    const [event] = received
    expect(event !== undefined && 'attemptId' in event).toBe(false)
    expect(trace(received)).toEqual([
      {
        type: 'policy.exited',
        operationId: testOperationId,
        policyId,
        policyName: 'audit',
        sequence: 1,
        at: 5n,
        duration: 5n,
        outcome: 'success',
        classification: successClassification,
      },
    ])
  })
})

describe('event correlation', () => {
  it('includes the operation name and dependency on every event', async () => {
    const recorder = createRecordingObserver()
    const options = { name: 'checkout', dependency: 'payments', observers: [recorder] }
    await execute(() => 'value', options)
    expect(recorder.events.map((event) => [event.operationName, event.dependency])).toEqual(
      Array(5).fill(['checkout', 'payments']),
    )
  })

  it('omits a name or dependency the caller did not supply', async () => {
    const recorder = createRecordingObserver()
    await execute(() => 'value', { observers: [recorder] })
    for (const event of recorder.events) {
      expect('operationName' in event || 'dependency' in event).toBe(false)
    }
  })
})

describe('event delivery', () => {
  it('is synchronous and precedes the next transition', async () => {
    const clock = createVirtualClock({ wall })
    const log: string[] = []
    const observer = (name: string): LifecycleObserver => ({
      onEvent(event) {
        log.push(`${name} ${event.type} at ${event.at.nanoseconds}`)
        clock.advanceBy(Duration.nanoseconds(1n))
      },
    })
    const running = execute(() => log.push('work'), {
      runtime: { time: clock },
      observers: [observer('first'), observer('second')],
    })
    expect(log).toEqual([
      'first operation.started at 0',
      'second operation.started at 0',
      'first attempt.started at 2',
      'second attempt.started at 2',
      'work',
    ])
    await running
    expect(log.slice(5)).toEqual([
      'first attempt.settled at 4',
      'second attempt.settled at 4',
      'first operation.settled at 6',
      'second operation.settled at 6',
      'first operation.quiescent at 8',
      'second operation.quiescent at 8',
    ])
  })

  it('shares one frozen event and keeps the observers present at the start', async () => {
    const first = createRecordingObserver()
    const second = createRecordingObserver()
    const observers: LifecycleObserver[] = [first, second]
    await execute(() => observers.splice(0), { observers })
    expect(second.events.length).toBe(5)
    for (const [index, event] of first.events.entries()) {
      expect(second.events[index]).toBe(event)
      expect(Object.isFrozen(event)).toBe(true)
    }
  })

  it('correlates concurrent operations with their own contexts and sequences', async () => {
    const recorder = createRecordingObserver()
    const contexts = await Promise.all(
      [0, 1].map(() => execute((context) => Promise.resolve(context), { observers: [recorder] })),
    )
    for (const { operation, attempt } of contexts) {
      const events = recorder.events.filter((event) => event.operationId === operation.id)
      expect(events.map((event) => event.sequence)).toEqual([1, 2, 3, 4, 5])
      const attempts = events.flatMap((event) => ('attemptId' in event ? [event.attemptId] : []))
      expect(attempts).toEqual([attempt.id, attempt.id])
      expect(events[0]?.at).toBe(operation.startedAt)
      expect(events[1]?.at).toBe(attempt.startedAt)
    }
    expect(recorder.events.length).toBe(10)
  })
})

describe('observer failure diagnostics', () => {
  it('routes thrown and rejected observer failures independently to onDiagnostic', async () => {
    const syncError = new Error('sync observer failure')
    const asyncError = new Error('async observer failure')
    const handlerError = new Error('diagnostic handler failure')
    const recorder = createRecordingObserver()
    const diagnostics: ExecutionDiagnostic[] = []
    const throwing: LifecycleObserver = {
      onEvent(event) {
        if (event.type === 'operation.started') throw syncError
      },
    }
    const rejecting = {
      onEvent(event: LifecycleEvent) {
        if (event.type === 'attempt.started') return Promise.reject(asyncError)
        return undefined
      },
    }
    const value = await execute(() => 'paid', {
      runtime: createRuntime(),
      observers: [throwing, rejecting, recorder],
      onDiagnostic(diagnostic) {
        diagnostics.push(diagnostic)
        throw handlerError
      },
    })
    for (let turn = 0; turn < 4; turn++) await Promise.resolve()
    expect(value).toBe('paid')
    expect(recorder.events.map((event) => event.type)).toEqual([
      'operation.started',
      'attempt.started',
      'attempt.settled',
      'operation.settled',
      'operation.quiescent',
    ])
    expect(diagnostics).toEqual([
      {
        type: 'observer.failed',
        operationId,
        eventType: 'operation.started',
        error: syncError,
      },
      {
        type: 'observer.failed',
        operationId,
        eventType: 'attempt.started',
        error: asyncError,
      },
    ])
  })
})

describe('policy defect diagnostics', () => {
  it('distinguishes failure sources through an outer policy and classifiers', async () => {
    const error = new Error('same error for every source')
    const passThrough = definePolicy({ name: 'outer', wrap: (_context, next) => next() })
    const supplied = definePolicy({ name: 'supplied', wrap: async () => failure(error) })
    const broken = definePolicy({
      name: 'broken',
      wrap() {
        throw error
      },
    })
    for (const { policies, source, policy } of [
      { policies: [], source: 'application', policy: undefined },
      { policies: [supplied], source: 'policy', policy: 'supplied' },
      { policies: [broken], source: 'policy-exception', policy: 'broken' },
    ]) {
      const recorder = createRecordingObserver()
      const diagnostics: ExecutionDiagnostic[] = []
      const outcome = await compose(passThrough, ...policies).executeOutcome(
        () => {
          throw error
        },
        {
          observers: [recorder],
          onDiagnostic: (diagnostic) => {
            diagnostics.push(diagnostic)
          },
          classifiers: [
            (candidate) =>
              candidate.kind === 'failure'
                ? { failureCategory: candidate.failureSource }
                : undefined,
          ],
        },
      )
      expect(outcome.kind).toBe('failure')
      if (outcome.kind === 'failure') {
        expect(outcome.error).toBe(error)
        expect(outcome.failureSource).toBe(source)
      }
      expect(outcome.policy?.name).toBe(policy)
      expect(outcome.classification.failureCategory).toBe(source)
      expect(
        recorder.events
          .filter((event) => event.type === 'policy.exited')
          .map((event) => event.classification.failureCategory),
      ).toEqual(policies.length ? [source, source] : [source])
      expect(diagnostics.map((diagnostic) => diagnostic.type)).toEqual(
        source === 'policy-exception' ? ['policy.failed'] : [],
      )
    }
  })

  it('reports an unexpected policy defect privately and keeps policy failure defaults', async () => {
    const testOperationId = Symbol('operation')
    const policyId = Symbol('policy')
    const sentinel = new Error('policy defect')
    const diagnosticsError = new Error('broken diagnostics')
    const diagnostics: ExecutionDiagnostic[] = []
    let invocations = 0
    const broken = definePolicy({
      name: 'broken',
      wrap() {
        throw sentinel
      },
    })
    const outcome = await compose(broken).executeOutcome(
      () => {
        invocations++
        return 'paid'
      },
      {
        runtime: createRuntime([testOperationId, policyId]),
        onDiagnostic(diagnostic) {
          diagnostics.push(diagnostic)
          throw diagnosticsError
        },
      },
    )
    expect(outcome.kind).toBe('failure')
    if (outcome.kind === 'failure') expect(outcome.error).toBe(sentinel)
    expect(outcome.classification).toEqual({
      retryability: 'non-retryable',
      healthImpact: 'neutral',
      failureCategory: 'unknown',
      completionCertainty: 'not-completed',
    })
    expect(invocations).toBe(0)
    expect(diagnostics).toEqual([
      {
        type: 'policy.failed',
        operationId: testOperationId,
        policyId,
        policyName: 'broken',
        error: sentinel,
      },
    ])
  })
})

describe('subscription composition', () => {
  it('delivers runtime, pipeline and execution observers in that order for every event', async () => {
    const policyId = Symbol('policy')
    const log: string[] = []
    const observe = (label: string): LifecycleObserver => ({
      onEvent(event) {
        log.push(`${label} ${event.type}`)
      },
    })
    const runtimeObserver = observe('runtime')
    const pipelineObserver = observe('pipeline')
    const executionObserver = observe('execution')
    const policy = definePolicy({
      name: 'pass-through',
      wrap: (_context, next) => next(),
    })
    const original = compose(policy)
    const observed = original.observe(pipelineObserver)
    expect(observed).not.toBe(original)

    await observed.execute(() => 'paid', {
      runtime: {
        ...createRuntime([operationId, policyId, attemptId]),
        observers: [runtimeObserver],
      },
      observers: [executionObserver],
    })

    const eventTypes = [
      'operation.started',
      'policy.entered',
      'attempt.started',
      'attempt.settled',
      'policy.exited',
      'operation.settled',
      'operation.quiescent',
    ] as const
    expect(log).toEqual(
      eventTypes.flatMap((type) =>
        ['runtime', 'pipeline', 'execution'].map((label) => `${label} ${type}`),
      ),
    )

    log.length = 0
    await original.execute(() => 'paid', {
      runtime: createRuntime([operationId, policyId, attemptId]),
    })
    expect(log).toEqual([])
  })
})

describe('typed observation filters', () => {
  it('reads event-only clocks only for interested events', async () => {
    const { runtime, readings } = createCountingRuntime()
    const received: AttemptStartedEvent[] = []
    const observer: LifecycleObserver<AttemptStartedEvent> = {
      types: ['attempt.started'],
      onEvent(event) {
        received.push(event)
        expect(typeof event.attemptId).toBe('symbol')
      },
    }

    expect(
      await execute(() => 'value', {
        runtime,
        observers: [observer],
        wallTimeOnEveryEvent: true,
      }),
    ).toBe('value')
    expect(received.map((event) => event.type)).toEqual(['attempt.started'])
    expect(readings).toEqual({ monotonic: 2, wall: 1 })
  })
})

describe('typed custom policy events', () => {
  it('delivers only observed custom events and rejects reserved names without impersonation', async () => {
    const testOperationId = Symbol('operation')
    const policyId = Symbol('policy')
    const testAttemptId = Symbol('attempt')
    const observedType = 'policy.custom.audit.decision' as const
    const unobservedType = 'policy.custom.audit.unobserved' as const
    const received: PolicyEvent<typeof observedType, { decision: string }>[] = []
    const diagnostics: ExecutionDiagnostic[] = []
    let observedFactoryCalls = 0
    let unobservedFactoryCalls = 0
    let reservedFactoryCalls = 0

    const observer: LifecycleObserver<PolicyEvent<typeof observedType, { decision: string }>> = {
      types: [observedType],
      onEvent(event) {
        received.push(event)
      },
    }

    const audit = definePolicy({
      name: 'audit',
      wrap(context, next) {
        context.emitEvent(observedType, () => {
          observedFactoryCalls++
          return { decision: 'allow' }
        })
        context.emitEvent(unobservedType, () => {
          unobservedFactoryCalls++
          return { decision: 'deny' }
        })
        const untypedContext = context as unknown as {
          emitEvent(type: string, payloadFactory: () => unknown): void
        }
        untypedContext.emitEvent('operation.started', () => {
          reservedFactoryCalls++
          return { forged: true }
        })
        return next()
      },
    })

    const result = await compose(audit).execute(() => 'paid', {
      runtime: createRuntime([testOperationId, policyId, testAttemptId]),
      name: 'checkout',
      dependency: 'payments',
      observers: [observer],
      onDiagnostic(diagnostic) {
        diagnostics.push(diagnostic)
      },
    })

    expect(result).toBe('paid')
    expect(received).toHaveLength(1)
    const [event] = received
    expect({
      type: event?.type,
      sequence: event?.sequence,
      policyId: event?.policyId,
      policyName: event?.policyName,
      operationId: event?.operationId,
      operationName: event?.operationName,
      dependency: event?.dependency,
      payload: event?.payload,
      hasAttemptId: event !== undefined && 'attemptId' in event,
    }).toEqual({
      type: observedType,
      sequence: 1,
      policyId,
      policyName: 'audit',
      operationId: testOperationId,
      operationName: 'checkout',
      dependency: 'payments',
      payload: { decision: 'allow' },
      hasAttemptId: false,
    })
    expect(observedFactoryCalls).toBe(1)
    expect(unobservedFactoryCalls).toBe(0)
    expect(reservedFactoryCalls).toBe(0)

    expect(diagnostics).toHaveLength(1)
    const [diagnostic] = diagnostics
    expect(diagnostic).toMatchObject({
      type: 'policy.event.failed',
      eventType: 'operation.started',
      operationId: testOperationId,
      policyId,
      policyName: 'audit',
    })
    expect(diagnostic?.error).toBeInstanceOf(TypeError)
  })
})

describe('reentrant policy event delivery', () => {
  it('delivers a nested policy event to every observer in FIFO order', async () => {
    const testOperationId = Symbol('operation')
    const policyId = Symbol('policy')
    const testAttemptId = Symbol('attempt')
    const outerType = 'policy.custom.outer' as const
    const nestedType = 'policy.custom.nested' as const
    const observedTypes = [outerType, nestedType] as const
    const log: string[] = []
    const sequencesReceivedByB: number[] = []
    let emit: PolicyContext['emitEvent'] | undefined

    const observerA: LifecycleObserver<PolicyEvent> = {
      types: observedTypes,
      onEvent(event) {
        log.push(`A ${event.type}`)
        if (event.type === outerType) {
          emit?.(nestedType, () => ({ phase: 'nested' }))
        }
      },
    }
    const observerB: LifecycleObserver<PolicyEvent> = {
      types: observedTypes,
      onEvent(event) {
        log.push(`B ${event.type}`)
        sequencesReceivedByB.push(event.sequence)
      },
    }

    const audit = definePolicy({
      name: 'audit',
      wrap(context, next) {
        emit = (type, payload) => context.emitEvent(type, payload)
        emit(outerType, () => ({ phase: 'outer' }))
        return next()
      },
    })

    const result = await compose(audit).execute(() => 'paid', {
      runtime: createRuntime([testOperationId, policyId, testAttemptId]),
      observers: [observerA, observerB],
    })

    expect(result).toBe('paid')
    expect(log).toEqual([`A ${outerType}`, `B ${outerType}`, `A ${nestedType}`, `B ${nestedType}`])
    expect(sequencesReceivedByB).toEqual([1, 2])
  })
})

describe('reentrant cancellation', () => {
  it('cancels on reentrant abort, rechecks cancellation, and keeps tied timestamps sequenced', async () => {
    for (const { target, expectedWrapCalls } of [
      { target: 'operation.started', expectedWrapCalls: 0 },
      { target: 'policy.entered', expectedWrapCalls: 0 },
      { target: 'attempt.started', expectedWrapCalls: 1 },
    ] as const) {
      const [testOperationId, policyId, testAttemptId] = [
        Symbol('operation'),
        Symbol('policy'),
        Symbol('attempt'),
      ]
      const controller = new AbortController()
      const reason = new Error(`sentinel reason for ${target}`)
      const events: LifecycleEvent[] = []
      const observer: LifecycleObserver = {
        onEvent(event) {
          events.push(event)
          if (event.type === target) controller.abort(reason)
        },
      }
      let wrapCalls = 0
      let workCalls = 0
      const passThrough = definePolicy({
        name: 'pass-through',
        wrap(_context, next) {
          wrapCalls++
          return next()
        },
      })

      const outcome = await compose(passThrough).executeOutcome(
        () => {
          workCalls++
          return 'paid'
        },
        {
          runtime: createRuntime([testOperationId, policyId, testAttemptId]),
          signal: controller.signal,
          observers: [observer],
        },
      )

      expect(outcome.kind).toBe('cancelled')
      if (outcome.kind === 'cancelled') expect(outcome.error).toBe(reason)
      expect(workCalls).toBe(0)
      expect(wrapCalls).toBe(expectedWrapCalls)
      expect(events.every((event) => event.at.nanoseconds === 0n)).toBe(true)
      expect(events.map((event) => event.sequence)).toEqual(events.map((_, index) => index + 1))
    }
  })
})

describe('selected settlement fields', () => {
  it('includes only explicitly selected values, errors and attributes in settlement summaries', async () => {
    const policyId = Symbol('policy')
    const selectedKey = new AttributeKey<string>('selected')
    const unselectedKey = new AttributeKey<string>('unselected')
    const attributes = new Attributes()
      .with(selectedKey, 'selected value')
      .with(unselectedKey, 'unselected value')
    const settlement = {
      value: true,
      error: true,
      attributes: [selectedKey],
    } as const

    const passThrough = definePolicy({
      name: 'pass-through',
      wrap: (_context, next) => next(),
    })
    const valueObserver = createRecordingObserver()
    const value = { receipt: 'paid' }
    expect(
      await compose(passThrough).execute(() => value, {
        runtime: createRuntime([operationId, policyId, attemptId]),
        attributes,
        observers: [valueObserver],
        settlement,
      }),
    ).toBe(value)

    const valueEvents = valueObserver.events.filter(
      (event) =>
        event.type === 'attempt.settled' ||
        event.type === 'policy.exited' ||
        event.type === 'operation.settled',
    )
    expect(valueEvents.map((event) => event.type)).toEqual([
      'attempt.settled',
      'policy.exited',
      'operation.settled',
    ])
    for (const event of valueEvents) {
      expect(event.value).toBe(value)
      expect(event.attributes).toEqual([{ key: selectedKey, value: 'selected value' }])
      expect('error' in event).toBe(false)
    }

    const thrown = { message: 'private message', stack: 'private stack' }
    const errorObserver = createRecordingObserver()
    await expect(
      compose().execute(
        () => {
          throw thrown
        },
        {
          runtime: createRuntime(),
          attributes,
          observers: [errorObserver],
          settlement,
        },
      ),
    ).rejects.toBe(thrown)

    const errorEvents = errorObserver.events.filter(
      (event) => event.type === 'attempt.settled' || event.type === 'operation.settled',
    )
    expect(errorEvents.map((event) => event.type)).toEqual(['attempt.settled', 'operation.settled'])
    for (const event of errorEvents) {
      expect(event.error).toEqual({ message: 'private message', stack: 'private stack' })
      expect(event.error).not.toBe(thrown)
      expect(event.attributes).toEqual([{ key: selectedKey, value: 'selected value' }])
      expect('value' in event).toBe(false)
    }
  })
})

describe('parent/child policy correlation', () => {
  it('delivers child policy and attempt events through the inherited runtime observer', async () => {
    const [
      parentOperation,
      parentPolicy,
      parentAttempt,
      childOperation,
      childPolicy,
      childAttempt,
    ] = [
      Symbol('parent operation'),
      Symbol('parent policy'),
      Symbol('parent attempt'),
      Symbol('child operation'),
      Symbol('child policy'),
      Symbol('child attempt'),
    ] as const
    expect(
      new Set([
        parentOperation,
        parentPolicy,
        parentAttempt,
        childOperation,
        childPolicy,
        childAttempt,
      ]).size,
    ).toBe(6)

    const recorder = createRecordingObserver()
    const passThrough = definePolicy({
      name: 'pass-through',
      wrap: (_context, next) => next(),
    })
    const pipeline = compose(passThrough)

    let child!: Promise<string>
    const parent = pipeline.execute(
      async (parentContext) => {
        child = pipeline.execute(() => 'child paid', {
          parent: parentContext,
          name: 'child',
          dependency: 'payments',
        })
        await child
        return 'parent paid'
      },
      {
        runtime: {
          ...createRuntime([
            parentOperation,
            parentPolicy,
            parentAttempt,
            childOperation,
            childPolicy,
            childAttempt,
          ]),
          observers: [recorder],
        },
      },
    )

    expect(await parent).toBe('parent paid')
    expect(await child).toBe('child paid')

    const events = recorder.events
    const parentEvents = events.filter((event) => event.operationId === parentOperation)
    const childEvents = events.filter((event) => event.operationId === childOperation)
    expect(childEvents.map((event) => event.type)).toEqual([
      'operation.started',
      'policy.entered',
      'attempt.started',
      'attempt.settled',
      'policy.exited',
      'operation.settled',
      'operation.quiescent',
    ])

    const childPolicyEvents = childEvents.filter(
      (event) => event.type === 'policy.entered' || event.type === 'policy.exited',
    )
    const childAttemptEvents = childEvents.filter(
      (event) => event.type === 'attempt.started' || event.type === 'attempt.settled',
    )
    for (const event of [...childPolicyEvents, ...childAttemptEvents]) {
      expect(event.operationId).toBe(childOperation)
      expect(event.parentOperationId).toBe(parentOperation)
    }
    for (const event of childEvents) {
      expect(event.operationName).toBe('child')
      expect(event.dependency).toBe('payments')
    }

    expect(
      childPolicyEvents.map((event) => ({
        type: event.type,
        policyId: event.policyId,
        policyName: event.policyName,
        hasAttemptId: 'attemptId' in event,
      })),
    ).toEqual([
      {
        type: 'policy.entered',
        policyId: childPolicy,
        policyName: 'pass-through',
        hasAttemptId: false,
      },
      {
        type: 'policy.exited',
        policyId: childPolicy,
        policyName: 'pass-through',
        hasAttemptId: false,
      },
    ])
    expect(
      childAttemptEvents.map((event) => ({
        type: event.type,
        attemptId: event.attemptId,
        attemptNumber: event.attemptNumber,
      })),
    ).toEqual([
      { type: 'attempt.started', attemptId: childAttempt, attemptNumber: 1 },
      { type: 'attempt.settled', attemptId: childAttempt, attemptNumber: 1 },
    ])

    const parentPolicyEvents = parentEvents.filter(
      (event) => event.type === 'policy.entered' || event.type === 'policy.exited',
    )
    expect(
      parentPolicyEvents.map((event) => ({
        type: event.type,
        policyId: event.policyId,
        policyName: event.policyName,
        hasParentOperationId: 'parentOperationId' in event,
      })),
    ).toEqual([
      {
        type: 'policy.entered',
        policyId: parentPolicy,
        policyName: 'pass-through',
        hasParentOperationId: false,
      },
      {
        type: 'policy.exited',
        policyId: parentPolicy,
        policyName: 'pass-through',
        hasParentOperationId: false,
      },
    ])

    for (const operationEvents of [parentEvents, childEvents]) {
      expect(operationEvents.length).toBeGreaterThan(0)
      const sequences = operationEvents.map((event) => event.sequence)
      expect(sequences).toEqual(sequences.map((_, index) => index + 1))
    }
  })
})

describe('correlation of nested and concurrent calls', () => {
  it('links every policy, attempt and denial to the invocation that called it', async () => {
    const recorder = createRecordingObserver()
    const inner = definePolicy({
      name: 'inner',
      wrap(context, next) {
        context.emitEvent('policy.custom.checked', () => 'ok')
        return next()
      },
    })
    const outer = definePolicy({
      name: 'outer',
      async wrap(_context, next) {
        const initial = next()
        await next({ attemptType: 'hedge' })
        return initial
      },
    })
    for (const semantics of [{ kind: 'read-only' }, { kind: 'non-idempotent' }] as const) {
      const start = recorder.events.length
      await compose(outer, inner).execute(() => Promise.resolve('value'), {
        semantics,
        observers: [recorder],
      })
      const events = recorder.events.slice(start)
      const [outermost, ...nested] = events.flatMap((event) =>
        event.type === 'policy.entered' ? [event] : [],
      )
      expect(outermost !== undefined && 'parentPolicyId' in outermost).toBe(false)
      expect(nested.map((event) => [event.parentPolicyId, event.attemptType])).toEqual([
        [outermost?.policyId, undefined],
        [outermost?.policyId, 'hedge'],
      ])
      const hedged = events.filter(
        (event) => 'parentPolicyId' in event && event.parentPolicyId === nested[1]?.policyId,
      )
      expect(hedged.map((event) => event.type)).toEqual(
        semantics.kind === 'read-only'
          ? ['attempt.started', 'attempt.settled']
          : ['repetition.denied'],
      )
      const custom = events.filter((event) => event.type === 'policy.custom.checked')
      expect(custom.map((event) => 'attemptType' in event && event.attemptType)).toEqual([
        false,
        'hedge',
      ])
    }
  })
})

describe('policy emissions and defects', () => {
  it('refuses an event emitted after the policy returned', async () => {
    const recorder = createRecordingObserver()
    const diagnostics: ExecutionDiagnostic[] = []
    let saved: PolicyContext | undefined
    let projected = false
    const leaking = definePolicy({
      name: 'leaking',
      wrap(context, next) {
        saved = context
        return next()
      },
    })
    const handle = compose(leaking).start(() => 'value', {
      observers: [recorder],
      onDiagnostic: (diagnostic) => void diagnostics.push(diagnostic),
    })
    await handle.quiescence
    saved?.emitEvent('policy.custom.late', () => {
      projected = true
    })
    expect(recorder.events.at(-1)?.type).toBe('operation.quiescent')
    expect(projected).toBe(false)
    expect(diagnostics.map((diagnostic) => diagnostic.type)).toEqual(['policy.event.failed'])
  })

  it('reports only errors other than the reason for its own cancellation', async () => {
    for (const isDefect of [false, true]) {
      const reason = new Error('stop')
      const diagnostics: ExecutionDiagnostic[] = []
      const controller = new AbortController()
      const waiting = definePolicy({
        name: 'waiting',
        async wrap({ runtime, signal }, next) {
          try {
            await runtime.time.sleep(Duration.seconds(1), signal)
          } catch (error) {
            throw isDefect ? new Error('defect') : error
          }
          return next()
        },
      })
      const handle = compose(waiting).start(() => 'value', {
        signal: controller.signal,
        onDiagnostic: (diagnostic) => void diagnostics.push(diagnostic),
      })
      controller.abort(reason)
      const outcome = await handle.outcome
      await handle.quiescence
      expect(outcome.kind).toBe('cancelled')
      expect(diagnostics.map((diagnostic) => diagnostic.type)).toEqual(
        isDefect ? ['policy.failed'] : [],
      )
    }
  })
})

describe('starts queued by a running observer', () => {
  it('delivers the start first and lets an observer cancel the work', async () => {
    for (const cancels of [false, true]) {
      const log: string[] = []
      const controller = new AbortController()
      let resume = () => {}
      const eager = definePolicy({
        name: 'eager',
        wrap(context, next) {
          return new Promise((resolve) => {
            // Observers call this while the event below is still being delivered.
            resume = () => {
              resolve(next())
            }
            context.emitEvent('policy.custom.go', () => undefined)
          })
        },
      })
      const observer: LifecycleObserver = {
        onEvent({ type }) {
          if (type === 'policy.custom.go') resume()
          log.push(type)
          if (cancels && type === 'attempt.started') controller.abort('stop')
        },
      }
      const outcome = await compose(eager).executeOutcome(() => void log.push('work'), {
        signal: controller.signal,
        observers: [observer],
      })
      expect(outcome.kind).toBe(cancels ? 'cancelled' : 'success')
      expect(log.slice(2, cancels ? 7 : 5)).toEqual([
        'policy.custom.go',
        'attempt.started',
        ...(cancels ? ['scope.cancelled', 'scope.cancelled', 'attempt.settled'] : ['work']),
      ])
      expect(log.includes('work')).toBe(!cancels)
    }
  })
})

describe('scope cancellation', () => {
  const describeCancellations = (events: readonly LifecycleEvent[]) =>
    events.flatMap((event) => {
      if (event.type !== 'scope.cancelled') return []
      let name: string | number | undefined
      if (event.scope === 'attempt') name = event.attemptNumber
      else if (event.scope === 'policy') name = event.policyName
      else name = event.operationName
      return [[event.scope, event.source, name]]
    })
  const outer = definePolicy({ name: 'outer', wrap: (_context, next) => next() })

  it('reports every running scope once with the source, descendants first and without the reason', async () => {
    for (const source of ['explicit', 'external', 'deadline'] as const) {
      const time = createVirtualClock()
      const controller = new AbortController()
      const recorder = createRecordingObserver()
      const handle = compose(outer).start(() => time.sleep(Duration.seconds(2)), {
        name: 'charge',
        runtime: { time },
        signal: controller.signal,
        deadline: Deadline.after(Duration.seconds(1), time),
        observers: [recorder],
      })
      await time.advanceByAsync(Duration.milliseconds(1))
      if (source === 'explicit') handle.cancel('private')
      if (source === 'external') controller.abort('private')
      await time.advanceByAsync(Duration.seconds(2))
      await handle.quiescence
      expect(describeCancellations(recorder.events)).toEqual([
        ['attempt', source, 1],
        ['policy', source, 'outer'],
        ['operation', source, 'charge'],
      ])
      const cancelled = recorder.events.filter(({ type }) => type === 'scope.cancelled')
      expect(cancelled.every((event) => !Object.values(event).includes('private'))).toBe(true)
    }
  })

  it('stays silent when scopes end normally or the submission was already cancelled', async () => {
    const recorder = createRecordingObserver()
    await compose(outer).execute(() => 'paid', { observers: [recorder] })
    const controller = new AbortController()
    controller.abort()
    await compose(outer).executeOutcome(() => 'paid', {
      signal: controller.signal,
      observers: [recorder],
    })
    expect(describeCancellations(recorder.events)).toEqual([])
  })

  it('reports only the attempt that its own call deadline reached', async () => {
    const time = createVirtualClock()
    const recorder = createRecordingObserver()
    const budget = definePolicy({
      name: 'budget',
      wrap: (_context, next) => next({ deadline: Deadline.after(Duration.seconds(1), time) }),
    })
    const outcome = compose(budget).executeOutcome(() => time.sleep(Duration.seconds(2)), {
      runtime: { time },
      observers: [recorder],
    })
    await time.advanceByAsync(Duration.seconds(2))
    expect((await outcome).kind).toBe('timeout')
    expect(describeCancellations(recorder.events)).toEqual([['attempt', 'deadline', 1]])
  })

  it('reports an unfinished child when the work of its parent returns', async () => {
    const time = createVirtualClock()
    const recorder = createRecordingObserver()
    const handle = startOperation(
      (parent) => {
        void startOperation(() => time.sleep(Duration.seconds(1)), { parent, name: 'child' })
      },
      { name: 'parent', runtime: { time, observers: [recorder] } },
    )
    await time.advanceByAsync(Duration.seconds(1))
    await handle.quiescence
    expect(describeCancellations(recorder.events)).toEqual([
      ['attempt', 'disposal', 1],
      ['operation', 'disposal', 'child'],
    ])
  })
})
