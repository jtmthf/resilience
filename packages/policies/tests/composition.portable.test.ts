import { describe, expect, it } from '@fixture/test-runner'
import {
  compose,
  idempotent,
  nonIdempotent,
  readOnly,
  type AttemptContext,
  type ExecutionOptions,
  type ExplicitPipeline,
  type Pipeline,
} from '@resilience/execution'
import { createRecordingObserver } from '@resilience/execution/testing'
import { fixed } from '@resilience/schedule'
import { Duration } from '@resilience/time'
import { createVirtualClock, type VirtualClock } from '@resilience/time/testing'
import { deadline, retry, timeout } from '../src/index.js'

interface Scenario extends Pick<ExecutionOptions, 'semantics' | 'classifiers'> {
  readonly work: (context: AttemptContext, clock: VirtualClock) => unknown
  readonly cancelAt?: { readonly seconds: number; readonly reason: unknown }
}

/** Runs one operation to quiescence on virtual time. All times are in seconds from its start. */
async function run(
  pipeline: ExplicitPipeline<Pipeline>,
  { work, cancelAt, semantics = readOnly(), classifiers }: Scenario,
) {
  const clock = createVirtualClock()
  const now = () => Number(clock.monotonicNow().nanoseconds) / 1e9
  const recorder = createRecordingObserver()
  const starts: number[] = []
  const handle = pipeline.start(
    (context) => {
      starts.push(now())
      return work(context, clock)
    },
    { semantics, classifiers, runtime: { time: clock }, observers: [recorder] },
  )
  const settling = handle.outcome.then((outcome) => ({
    outcome,
    settledAt: now(),
    outstanding: handle.outstandingWork,
  }))
  const quiescing = handle.quiescence.then(() => ({
    quiescentAt: now(),
    pendingTimers: clock.pendingTimerCount,
  }))
  if (cancelAt) {
    await clock.advanceByAsync(Duration.seconds(cancelAt.seconds))
    handle.cancel(cancelAt.reason)
  }
  await clock.advanceByAsync(Duration.minutes(1))
  const { outcome, settledAt, outstanding } = await settling
  return {
    outcome,
    /** What the caller saw, and the work still running at that moment. */
    observed: { kind: outcome.kind, starts, settledAt, outstanding },
    ...(await quiescing),
    suppressions: recorder.events.flatMap((event) =>
      event.type === 'policy.custom.retry.suppressed' ? [event.payload] : [],
    ),
  }
}

/** Takes this long whatever its signal says. */
const ignoringSignal =
  (seconds: number): Scenario['work'] =>
  (_context, clock) =>
    clock.sleep(Duration.seconds(seconds))

/** Takes this long unless its signal stops it first. */
const obeyingSignal =
  (seconds: number): Scenario['work'] =>
  ({ signal }, clock) =>
    clock.sleep(Duration.seconds(seconds), signal)

const failingAfter =
  (seconds: number, error: Error): Scenario['work'] =>
  async (_context, clock) => {
    await clock.sleep(Duration.seconds(seconds))
    throw error
  }

const unavailable = new Error('unavailable')
const retrying = retry({ schedule: fixed('1s') })
const timeoutOutside = compose(timeout('2s'), retrying)
const timeoutInside = compose(retrying, timeout('2s'))

describe('the order of timeout and retry', () => {
  it('spends one timeout on every call or gives each call its own', async () => {
    const work = ignoringSignal(5.5)
    const outside = await run(timeoutOutside, { work })
    expect(outside.observed).toEqual({
      kind: 'timeout',
      starts: [0],
      settledAt: 2,
      outstanding: 1,
    })
    expect(outside.quiescentAt).toBe(5.5)

    const inside = await run(timeoutInside, { work })
    // The first call finishes at 5.5 seconds. The others are still running at 8.
    expect(inside.observed).toEqual({
      kind: 'timeout',
      starts: [0, 3, 6],
      settledAt: 8,
      outstanding: 2,
    })
    expect(inside.quiescentAt).toBe(11.5)
  })

  it('counts backoff towards an outer timeout only', async () => {
    const work = failingAfter(0.4, unavailable)
    expect((await run(timeoutOutside, { work })).observed).toEqual({
      kind: 'timeout',
      starts: [0, 1.4],
      settledAt: 2,
      outstanding: 0,
    })
    const inside = await run(timeoutInside, { work })
    expect(inside.observed).toEqual({
      kind: 'failure',
      starts: [0, 1.4, 2.8],
      settledAt: 3.2,
      outstanding: 0,
    })
    expect(inside.outcome).toMatchObject({ error: unavailable })
  })
})

describe('a deadline around retry and timeout', () => {
  const pipeline = compose(deadline('10s'), retry({ schedule: fixed('4s') }), timeout('2s'))

  it('expires during backoff without starting another call', async () => {
    const result = await run(pipeline, { work: ignoringSignal(20) })
    // The third call would start at 12 seconds.
    expect(result.observed).toEqual({
      kind: 'timeout',
      starts: [0, 6],
      settledAt: 10,
      outstanding: 2,
    })
    expect(result.quiescentAt).toBe(26)
    expect(result.pendingTimers).toBe(0)
  })

  it('preserves the reason for a cancellation during work or backoff', async () => {
    const reason = { stop: true }
    for (const { work, seconds, outstanding, quiescentAt } of [
      { work: obeyingSignal(5), seconds: 1, outstanding: 0, quiescentAt: 1 },
      { work: ignoringSignal(5), seconds: 1, outstanding: 1, quiescentAt: 5 },
      // The call timed out at two seconds, so these interrupt the wait until six.
      { work: obeyingSignal(5), seconds: 3, outstanding: 0, quiescentAt: 3 },
      { work: ignoringSignal(5), seconds: 3, outstanding: 1, quiescentAt: 5 },
    ]) {
      const result = await run(pipeline, { work, cancelAt: { seconds, reason } })
      expect(result.observed).toMatchObject({ kind: 'cancelled', starts: [0], settledAt: seconds })
      expect(result.outcome.kind === 'cancelled' && result.outcome.error).toBe(reason)
      expect(result.observed.outstanding).toBe(outstanding)
      expect(result.quiescentAt).toBe(quiescentAt)
      expect(result.pendingTimers).toBe(0)
    }
  })

  it('retries transient failures and stops at a permanent one', async () => {
    const permanent = new Error('not found')
    const result = await run(pipeline, {
      work({ attempt }) {
        throw attempt.number === 1 ? unavailable : permanent
      },
      classifiers: [
        (outcome) =>
          outcome.kind === 'failure' && outcome.error === permanent
            ? { retryability: 'non-retryable', failureCategory: 'permanent' }
            : undefined,
      ],
    })
    expect(result.observed).toEqual({
      kind: 'failure',
      starts: [0, 4],
      settledAt: 4,
      outstanding: 0,
    })
    expect(result.outcome).toMatchObject({ error: permanent })
    expect(result.suppressions).toEqual([])
  })
})

describe('repetition safety after a failure or timeout', () => {
  it('never repeats a non-idempotent operation that might have taken effect', async () => {
    for (const { work, kind, settledAt, outstanding, reason } of [
      {
        work: failingAfter(1, unavailable),
        kind: 'failure',
        settledAt: 1,
        outstanding: 0,
        reason: 'unknown-completion',
      },
      // The work succeeds a second after the caller has given up on it.
      {
        work: ignoringSignal(3),
        kind: 'timeout',
        settledAt: 2,
        outstanding: 1,
        reason: 'unsafe-overlap',
      },
    ]) {
      const result = await run(timeoutInside, { work, semantics: nonIdempotent() })
      expect(result.observed).toEqual({ kind, starts: [0], settledAt, outstanding })
      expect(result.suppressions).toEqual([{ attempts: 1, reason }])
    }
  })

  it('repeats a non-idempotent operation once a failure is known to have had no effect', async () => {
    const result = await run(timeoutInside, {
      work({ attempt }) {
        if (attempt.number === 1) throw unavailable
      },
      semantics: nonIdempotent(),
      classifiers: [
        (outcome) =>
          outcome.kind === 'failure' ? { completionCertainty: 'not-completed' } : undefined,
      ],
    })
    expect(result.observed).toMatchObject({ kind: 'success', starts: [0, 1] })
  })

  it('repeats an idempotent operation after a timeout only if the work has stopped', async () => {
    const semantics = idempotent()
    const stopped = await run(timeoutInside, { work: obeyingSignal(5), semantics })
    expect(stopped.observed).toMatchObject({ kind: 'timeout', starts: [0, 3, 6], settledAt: 8 })
    const running = await run(timeoutInside, { work: ignoringSignal(5), semantics })
    expect(running.observed).toMatchObject({ kind: 'timeout', starts: [0], settledAt: 2 })
    expect(running.suppressions).toEqual([{ attempts: 1, reason: 'unsafe-overlap' }])
  })
})
