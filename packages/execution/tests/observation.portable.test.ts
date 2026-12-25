import { describe, expect, it } from '@fixture/test-runner'
import { Duration, WallClockInstant, type Clock } from '@resilience/time'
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

/** Replaces opaque values with literals so traces from separate runs compare by value. */
function trace(events: readonly LifecycleEvent[]): unknown[] {
  const operations: symbol[] = []
  const attempts: symbol[] = []
  const position = (ids: symbol[], id: symbol): number => {
    if (!ids.includes(id)) ids.push(id)
    return ids.indexOf(id) + 1
  }
  return events.map((event) => {
    const fields: Record<string, unknown> = {
      ...event,
      operationId: position(operations, event.operationId),
      at: event.at.nanoseconds,
    }
    if ('attemptId' in event) fields['attemptId'] = position(attempts, event.attemptId)
    if ('duration' in event) fields['duration'] = event.duration.nanoseconds
    if (event.wallTime) fields['wallTime'] = event.wallTime.epochNanoseconds
    return fields
  })
}

for (const [name, runner] of [
  ['standalone', { execute, executeOutcome }],
  ['empty pipeline', compose()],
] as const) {
  describe(`${name} observation`, () => {
    it('replays the lifecycle of a successful operation', async () => {
      const run = async () => {
        const clock = createVirtualClock({ wall })
        const recorder = createRecordingObserver()
        const value = await runner.execute(
          async () => {
            await Promise.resolve()
            clock.advanceBy(Duration.nanoseconds(5n))
            return 'private value'
          },
          { clock, observers: [recorder] },
        )
        expect(value).toBe('private value')
        return trace(recorder.events)
      }
      const attempt = { operationId: 1, attemptId: 1, attemptNumber: 1, attemptType: 'initial' }
      const expected = [
        { type: 'operation.started', operationId: 1, sequence: 1, at: 0n, wallTime: 1_000n },
        { type: 'attempt.started', ...attempt, sequence: 2, at: 0n },
        {
          type: 'attempt.settled',
          ...attempt,
          sequence: 3,
          at: 5n,
          outcome: 'success',
          duration: 5n,
        },
        {
          type: 'operation.settled',
          operationId: 1,
          sequence: 4,
          at: 5n,
          outcome: 'success',
          duration: 5n,
        },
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
        const options = { clock: createVirtualClock({ wall }), observers: [recorder] }
        await expect(runner.execute(work, options)).rejects.toBe(error)
        const attempt = { operationId: 1, attemptId: 1, attemptNumber: 1, attemptType: 'initial' }
        const settled = { at: 0n, outcome: 'failure', duration: 0n }
        expect(trace(recorder.events)).toEqual([
          { type: 'operation.started', operationId: 1, sequence: 1, at: 0n, wallTime: 1_000n },
          { type: 'attempt.started', ...attempt, sequence: 2, at: 0n },
          { type: 'attempt.settled', ...attempt, sequence: 3, ...settled },
          { type: 'operation.settled', operationId: 1, sequence: 4, ...settled },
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
      expect(outcome).toEqual({ kind: 'failure', error })
      expect(failures).toBe(24)
      expect(before.events.length).toBe(8)
      expect(after.events).toEqual(before.events)
    })

    it('contains the rejection of an asynchronous observer without waiting for it', async () => {
      const recorder = createRecordingObserver()
      const observers = [{ onEvent: () => Promise.reject(new Error('export failed')) }, recorder]
      expect(await runner.execute(() => 'paid', { observers })).toBe('paid')
      const stalled = [{ onEvent: () => new Promise<void>(() => {}) }, recorder]
      expect(await runner.execute(() => 'paid', { observers: stalled })).toBe('paid')
      expect(recorder.events.length).toBe(8)
    })
  })
}

/** Counts readings, so tests can prove which ones an execution takes. */
function createCountingClock() {
  const time = createVirtualClock({ wall })
  const readings = { monotonic: 0, wall: 0 }
  const clock: Clock = {
    monotonicNow() {
      readings.monotonic++
      return time.monotonicNow()
    },
    wallNow() {
      readings.wall++
      return time.wallNow()
    },
  }
  return { clock, readings }
}

describe('event-only clock readings', () => {
  it('are skipped without an observer', async () => {
    for (const options of [{}, { observers: [] }]) {
      const { clock, readings } = createCountingClock()
      await execute(() => 'value', { clock, ...options, wallTimeOnEveryEvent: true })
      // The attempt context alone needs the two start times.
      expect(readings).toEqual({ monotonic: 2, wall: 0 })
    }
  })

  it('anchor an observed operation to the wall clock once', async () => {
    const { clock, readings } = createCountingClock()
    const recorder = createRecordingObserver()
    await execute(() => 'value', { clock, observers: [recorder, createRecordingObserver()] })
    expect(readings).toEqual({ monotonic: 4, wall: 1 })
    expect(recorder.events.filter((event) => 'wallTime' in event).length).toBe(1)
  })

  it('add one wall-clock reading per event on request', async () => {
    const { clock, readings } = createCountingClock()
    const recorder = createRecordingObserver()
    await execute(() => 'value', { clock, observers: [recorder], wallTimeOnEveryEvent: true })
    expect(readings).toEqual({ monotonic: 4, wall: 4 })
    expect(recorder.events.map((event) => event.wallTime?.epochNanoseconds)).toEqual([
      1_000n,
      1_000n,
      1_000n,
      1_000n,
    ])
  })

  it('cannot replace the outcome when they fail', async () => {
    const time = createVirtualClock({ wall })
    let working = true
    const clock: Clock = {
      monotonicNow() {
        if (!working) throw new Error('broken clock')
        return time.monotonicNow()
      },
      wallNow() {
        throw new Error('broken wall clock')
      },
    }
    const work = () => {
      working = false
      return 'paid'
    }
    expect(await execute(work, { clock, observers: [createRecordingObserver()] })).toBe('paid')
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
      clock,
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
    ])
  })

  it('shares one frozen event and keeps the observers present at the start', async () => {
    const first = createRecordingObserver()
    const second = createRecordingObserver()
    const observers: LifecycleObserver[] = [first, second]
    await execute(() => observers.splice(0), { observers })
    expect(second.events.length).toBe(4)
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
      expect(events.map((event) => event.sequence)).toEqual([1, 2, 3, 4])
      const attempts = events.flatMap((event) => ('attemptId' in event ? [event.attemptId] : []))
      expect(attempts).toEqual([attempt.id, attempt.id])
      expect(events[0]?.at).toBe(operation.startedAt)
      expect(events[1]?.at).toBe(attempt.startedAt)
    }
    expect(recorder.events.length).toBe(8)
  })
})
