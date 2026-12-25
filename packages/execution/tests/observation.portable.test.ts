import { describe, expect, it } from '@fixture/test-runner'
import { Duration, WallClockInstant, type TimeSource } from '@resilience/time'
import { createVirtualClock } from '@resilience/time/testing'
import {
  compose,
  execute,
  executeOutcome,
  type LifecycleEvent,
  type LifecycleObserver,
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
function createRuntime() {
  const ids = [operationId, attemptId]
  return {
    time: createVirtualClock({ wall }),
    generateId() {
      const id = ids.shift()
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
      expect(outcome).toEqual({ kind: 'failure', error, classification: failureClassification })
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
