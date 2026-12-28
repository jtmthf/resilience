import { describe, expect, it } from '@fixture/test-runner'
import {
  compose,
  idempotent,
  nonIdempotent,
  operation,
  readOnly,
  type AttemptContext,
  type ClassifiedOutcome,
  type ExecutionOptions,
  type ExplicitPipeline,
  type Pipeline,
  type Policy,
} from '@resiliencejs/execution'
import { createRecordingObserver } from '@resiliencejs/execution/testing'
import { fixed, immediate } from '@resiliencejs/schedule'
import { createSeededRandom } from '@resiliencejs/schedule/testing'
import { Duration, type TimeSource } from '@resiliencejs/time'
import { createVirtualClock, type VirtualClock } from '@resiliencejs/time/testing'
import {
  aggregateErrors,
  deadline,
  fallback,
  poll,
  repeat,
  retry,
  timeout,
  when,
  type RetryOptions,
} from '../src/index.js'

interface Scenario extends Pick<ExecutionOptions, 'semantics' | 'classifiers' | 'name'> {
  readonly work: (context: AttemptContext, clock: VirtualClock) => unknown
  readonly cancelAt?: { readonly seconds: number; readonly reason: unknown }
  readonly seed?: number
}

type Startable = Pick<ExplicitPipeline<Pipeline<unknown>>, 'start'>

/** Runs one operation to quiescence on virtual time. All times are in seconds from its start. */
async function run(pipeline: Startable, scenario: Scenario) {
  const [result] = await runTogether(pipeline, [scenario])
  if (!result) throw new Error('Expected a result')
  return result
}

/** Starts an operation for each scenario at the same instant on one clock. */
async function runTogether(pipeline: Startable, scenarios: readonly Scenario[]) {
  const clock = createVirtualClock()
  const results = Promise.all(
    scenarios.map((scenario) => observe(pipeline, { ...scenario, clock })),
  )
  await clock.advanceByAsync(Duration.hours(1))
  return results
}

async function observe(
  pipeline: Startable,
  {
    clock,
    work,
    cancelAt,
    semantics = readOnly(),
    classifiers,
    name,
    seed = 0,
  }: Scenario & { readonly clock: VirtualClock },
) {
  const now = () => Number(clock.monotonicNow().nanoseconds) / 1e9
  const recorder = createRecordingObserver()
  const starts: number[] = []
  const handle = pipeline.start(
    (context) => {
      starts.push(now())
      return work(context, clock)
    },
    {
      name,
      semantics,
      classifiers,
      runtime: { time: clock, random: createSeededRandom(seed) },
      observers: [recorder],
    },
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
    await clock.sleep(Duration.seconds(cancelAt.seconds))
    handle.cancel(cancelAt.reason)
  }
  const { outcome, settledAt, outstanding } = await settling
  const quiescent = await quiescing
  const { events } = recorder
  return {
    outcome,
    /** What the caller saw, and the work still running at that moment. */
    observed: { kind: outcome.kind, starts, settledAt, outstanding },
    ...quiescent,
    entered: events.flatMap((event) => (event.type === 'policy.entered' ? [event.policyName] : [])),
    decisions: events.flatMap(({ type }) =>
      type.startsWith('policy.custom.') ? [type.slice('policy.custom.'.length)] : [],
    ),
    suppressions: events.flatMap((event) =>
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

/** Compare with toBe, since matchers treat distinct errors with the same message as equal. */
const errorOf = (outcome: ClassifiedOutcome<unknown> | undefined): unknown =>
  outcome === undefined || outcome.kind === 'success' ? undefined : outcome.error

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
    expect(errorOf(inside.outcome)).toBe(unavailable)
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
      expect(errorOf(result.outcome)).toBe(reason)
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
    expect(errorOf(result.outcome)).toBe(permanent)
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

describe('a fallback around retry and timeout', () => {
  /** The provider takes a second and records each outcome it is asked to replace. */
  function recovering(options: RetryOptions = {}) {
    const replaced: ClassifiedOutcome<unknown>[] = []
    const provider = fallback(async (outcome, { runtime }) => {
      replaced.push(outcome)
      await runtime.time.sleep(Duration.seconds(1))
      return 'cached'
    })
    const pipeline = compose(
      deadline('10s'),
      provider,
      retry({ schedule: fixed('1s'), ...options }),
      timeout('2s'),
    )
    return { replaced, pipeline }
  }

  it('recovers once from the final error, a domain error or an aggregate', async () => {
    const errors = [new Error('first'), new Error('second'), new Error('third')]
    const domain = new Error('catalog unavailable')
    const errorsIn = (error: unknown): unknown[] =>
      error instanceof AggregateError ? error.errors : [error]
    for (const { exhaustion, failureSource, expected } of [
      { exhaustion: undefined, failureSource: 'application', expected: errors.slice(2) },
      { exhaustion: () => domain, failureSource: 'policy', expected: [domain] },
      { exhaustion: aggregateErrors(), failureSource: 'policy', expected: errors },
    ]) {
      const { pipeline, replaced } = recovering({ exhaustion })
      const result = await run(pipeline, {
        work({ attempt }) {
          throw errors[attempt.number - 1]
        },
      })
      expect(result.outcome).toMatchObject({ kind: 'success', value: 'cached' })
      expect(result.observed).toEqual({
        kind: 'success',
        starts: [0, 1, 2],
        settledAt: 3,
        outstanding: 0,
      })
      expect(result.decisions).toEqual([
        'retry.scheduled',
        'retry.scheduled',
        'retry.exhausted',
        'fallback.selected',
        'fallback.succeeded',
      ])
      expect(replaced).toMatchObject([{ kind: 'failure', failureSource }])
      const recovered = errorsIn(errorOf(replaced[0]))
      expect(recovered.length).toBe(expected.length)
      for (const [index, error] of expected.entries()) expect(recovered[index]).toBe(error)
    }
  })

  it('answers the caller while timed-out calls are still running', async () => {
    const { pipeline, replaced } = recovering()
    const result = await run(pipeline, { work: ignoringSignal(5.5) })
    expect(replaced).toMatchObject([{ kind: 'timeout' }])
    // The calls finish at 5.5, 8.5 and 11.5 seconds.
    expect(result.observed).toEqual({
      kind: 'success',
      starts: [0, 3, 6],
      settledAt: 9,
      outstanding: 1,
    })
    expect(result.quiescentAt).toBe(11.5)
  })

  it('recovers the original failure when retry stops before exhaustion', async () => {
    let exhaustions = 0
    const exhaustion = () => new Error(`exhausted ${++exhaustions}`)
    for (const { decisions, ...scenario } of [
      {
        classifiers: [() => ({ retryability: 'non-retryable' }) as const],
        decisions: ['fallback.selected', 'fallback.succeeded'],
      },
      {
        semantics: nonIdempotent(),
        decisions: ['retry.suppressed', 'fallback.selected', 'fallback.succeeded'],
      },
    ]) {
      const { pipeline, replaced } = recovering({ exhaustion })
      const result = await run(pipeline, { ...scenario, work: failingAfter(1, unavailable) })
      expect(result.observed).toMatchObject({ kind: 'success', starts: [0], settledAt: 2 })
      expect(result.decisions).toEqual(decisions)
      expect(replaced.length).toBe(1)
      expect(errorOf(replaced[0])).toBe(unavailable)
    }
    expect(exhaustions).toBe(0)
  })

  it('leaves cancellation and the enclosing deadline to the caller', async () => {
    const work = ignoringSignal(20)
    const schedule = fixed('4s')
    const expired = recovering({ schedule })
    const late = await run(expired.pipeline, { work })
    expect(late.observed).toEqual({
      kind: 'timeout',
      starts: [0, 6],
      settledAt: 10,
      outstanding: 2,
    })
    expect(late.quiescentAt).toBe(26)
    expect(late.decisions).toEqual(['retry.scheduled', 'retry.scheduled'])

    const reason = { stop: true }
    const cancelled = recovering({ schedule })
    const stopped = await run(cancelled.pipeline, { work, cancelAt: { seconds: 3, reason } })
    expect(stopped.observed).toEqual({
      kind: 'cancelled',
      starts: [0],
      settledAt: 3,
      outstanding: 1,
    })
    expect(errorOf(stopped.outcome)).toBe(reason)
    expect(stopped.quiescentAt).toBe(20)
    expect(stopped.decisions).toEqual(['retry.scheduled'])
    expect([...expired.replaced, ...cancelled.replaced]).toEqual([])
  })
})

describe('a conditional between two recovery strategies', () => {
  const pipeline = compose(
    deadline('30s'),
    when(({ operation: { name } }) => name === 'interactive', {
      use: compose(
        fallback('cached'),
        retry({ maxAttempts: 2, schedule: fixed('1s') }),
        timeout('1s'),
      ),
      otherwise: poll({ until: (value) => value === 'done', interval: '5s' }),
    }),
  )

  it('applies only the policies of the selected branch', async () => {
    const interactive = await run(pipeline, { name: 'interactive', work: ignoringSignal(2.5) })
    expect(interactive.outcome).toMatchObject({ kind: 'success', value: 'cached' })
    expect(interactive.observed).toEqual({
      kind: 'success',
      starts: [0, 2],
      settledAt: 3,
      outstanding: 1,
    })
    expect(interactive.quiescentAt).toBe(4.5)
    expect(interactive.entered).toEqual([
      'deadline',
      'conditional',
      'fallback',
      'retry',
      'timeout',
      'timeout',
    ])

    // Two seconds would exceed the timeout in the other branch.
    const batch = await run(pipeline, {
      name: 'batch',
      async work({ attempt }, clock) {
        await clock.sleep(Duration.seconds(2))
        return attempt.number === 3 ? 'done' : 'pending'
      },
    })
    expect(batch.outcome).toMatchObject({ kind: 'success', value: 'done' })
    expect(batch.observed).toEqual({
      kind: 'success',
      starts: [0, 7, 14],
      settledAt: 16,
      outstanding: 0,
    })
    expect(batch.entered).toEqual(['deadline', 'conditional', 'poll'])
  })

  it('leaves a failure alone when the fallback is in the other branch', async () => {
    const result = await run(pipeline, { name: 'batch', work: failingAfter(1, unavailable) })
    expect(errorOf(result.outcome)).toBe(unavailable)
    expect(result.observed).toMatchObject({ kind: 'failure', starts: [0], settledAt: 1 })
    expect(result.decisions).toEqual(['conditional.selected'])
  })
})

it('gives simultaneous operations the results they would have alone', async () => {
  const shared = compose(
    deadline('30s'),
    fallback((outcome) =>
      outcome.kind === 'failure' && outcome.error instanceof AggregateError
        ? `${outcome.error.errors.length} errors`
        : 'cached',
    ),
    repeat({ times: 2, interval: '1s', collect: true }),
    retry({ exhaustion: aggregateErrors() }),
    timeout('2s'),
  )
  const numbered: Scenario['work'] = async ({ attempt }, clock) => {
    await clock.sleep(Duration.seconds(0.3))
    return attempt.number
  }
  const flaky: Scenario['work'] = (context, clock) => {
    if (context.attempt.number % 2 === 1) throw unavailable
    return numbered(context, clock)
  }
  const scenarios: Scenario[] = [
    { work: numbered },
    { work: flaky, seed: 1 },
    { work: flaky, seed: 2 },
    { work: failingAfter(0.3, unavailable), seed: 3 },
    { work: ignoringSignal(5), seed: 4 },
    { work: numbered, semantics: nonIdempotent() },
    { work: numbered, cancelAt: { seconds: 0.5, reason: 'stop' } },
  ]
  const together = await runTogether(shared, scenarios)
  expect(
    together.map(({ outcome }) => (outcome.kind === 'success' ? outcome.value : outcome.kind)),
  ).toEqual([[1, 2], [2, 4], [2, 4], '3 errors', '3 errors', 'rejected', 'cancelled'])
  expect(together.map(({ observed }) => observed.starts.length)).toEqual([2, 4, 4, 3, 3, 1, 1])
  // Different seeds give the two flaky operations different delays.
  expect(together[1]?.observed.starts).not.toEqual(together[2]?.observed.starts)

  for (const [index, scenario] of scenarios.entries()) {
    const { observed, quiescentAt, decisions } = await run(shared, scenario)
    expect(together[index]).toMatchObject({ observed, quiescentAt, decisions })
  }
})

describe('sustained repetition', () => {
  it('bounds timer registrations per attempt and releases them at quiescence', async () => {
    const clock = createVirtualClock()
    let registrations = 0
    const time: TimeSource = {
      monotonicNow: () => clock.monotonicNow(),
      wallNow: () => clock.wallNow(),
      schedule(delay, callback) {
        registrations++
        return clock.schedule(delay, callback)
      },
      sleep(delay, signal) {
        registrations++
        return clock.sleep(delay, signal)
      },
    }
    const maxAttempts = 64
    const pipeline = compose(
      fallback('fallback'),
      retry({ maxAttempts, schedule: fixed('1ms') }),
      timeout('10s'),
    )
    for (const attempts of [1, 3, maxAttempts]) {
      registrations = 0
      let calls = 0
      const handle = pipeline.start(
        ({ signal }) => {
          signal.throwIfAborted()
          calls++
          if (calls < attempts) throw unavailable
          return 'value'
        },
        { semantics: readOnly(), runtime: { time, random: createSeededRandom(0) } },
      )
      await clock.advanceByAsync(Duration.milliseconds(attempts - 1))
      expect(await handle.outcome).toMatchObject({ kind: 'success', value: 'value' })
      await handle.quiescence
      expect(calls).toBe(attempts)
      // One timeout per attempt and one sleep between attempts.
      expect(registrations).toBeLessThanOrEqual(2 * attempts - 1)
      expect(clock.pendingTimerCount).toBe(0)
      expect(handle.outstandingWork).toBe(0)
    }
  })

  it('retries timeouts until cancelled, leaving only the last call to finish', async () => {
    const reason = { stop: true }
    const unlimited = retry({ maxAttempts: Infinity, schedule: fixed('1s') })
    const result = await run(compose(unlimited, timeout('2s')), {
      work: ignoringSignal(5),
      // The last call started at 297 seconds and timed out at 299.
      cancelAt: { seconds: 299.5, reason },
    })
    expect(result.observed).toEqual({
      kind: 'cancelled',
      starts: Array.from({ length: 100 }, (_, index) => index * 3),
      settledAt: 299.5,
      outstanding: 1,
    })
    expect(errorOf(result.outcome)).toBe(reason)
    expect(result.quiescentAt).toBe(302)
    expect(result.pendingTimers).toBe(0)
  })

  it('keeps recent results of unlimited repetition as retry recovers failures', async () => {
    const pipeline = compose(
      repeat<number>({
        times: Infinity,
        until: (value) => value === 130,
        collect: { limit: 3 },
      }),
      retry({ schedule: immediate() }),
      timeout('2s'),
    )
    const result = await run(pipeline, {
      async work({ attempt }, clock): Promise<number> {
        await clock.sleep(Duration.seconds(1))
        if (attempt.number % 3 === 0) throw unavailable
        return attempt.number
      },
    })
    expect(result.outcome).toMatchObject({ kind: 'success', value: [127, 128, 130] })
    expect(result.observed).toMatchObject({ settledAt: 130, outstanding: 0 })
    expect(result.observed.starts.length).toBe(130)
    expect(result.quiescentAt).toBe(130)
    expect(result.pendingTimers).toBe(0)
  })
})

it('requires a dynamically assembled pipeline to declare semantics before work starts', async () => {
  for (const [name, repeating] of [
    ['retry', retry()],
    ['repeat', repeat({ times: 1 })],
    ['poll', poll({ until: () => true })],
  ] as const) {
    const policies: Policy[] = [deadline('10s'), repeating, timeout('2s')]
    const pipeline = compose(...policies)
    let calls = 0
    const work = () => ++calls
    const message = new RegExp(`${name}.*operation.*semantics`, 'i')
    expect(() => pipeline.start(work)).toThrow(message)
    await expect(pipeline.execute(work)).rejects.toThrow(message)
    await expect(pipeline.executeOutcome(work)).rejects.toThrow(message)
    expect(calls).toBe(0)
    expect(await pipeline.execute(work, { semantics: readOnly() })).toBe(1)
    expect(await pipeline.execute(operation(work, readOnly()))).toBe(2)
  }
})
