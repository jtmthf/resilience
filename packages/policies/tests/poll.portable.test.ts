import { expect, it } from '@fixture/test-runner'
import { DeadlineExceededError, ResilienceError } from '@resiliencejs/cancellation'
import {
  compose,
  idempotent,
  nonIdempotent,
  readOnly,
  UnsafeRepetitionError,
  type LifecycleObserver,
  type Outcome,
} from '@resiliencejs/execution'
import { fixed, immediate, linear } from '@resiliencejs/schedule'
import { Duration } from '@resiliencejs/time'
import { createVirtualClock } from '@resiliencejs/time/testing'
import {
  deadline,
  fallback,
  poll,
  PollingExhaustedError,
  retry,
  timeout,
  type PollEvent,
} from '../src/index.js'

const semantics = readOnly()

const inSeconds = ({ nanoseconds }: { readonly nanoseconds: bigint }) => Number(nanoseconds) / 1e9

/** Logs the local observation count of each poll event in order, with any delay in seconds. */
function createPollLog() {
  const events: unknown[] = []
  const observer: LifecycleObserver<PollEvent> = {
    types: [
      'policy.custom.poll.scheduled',
      'policy.custom.poll.satisfied',
      'policy.custom.poll.exhausted',
    ],
    onEvent({ type, payload }) {
      const name = type.replace('policy.custom.poll.', '')
      const delay = 'delay' in payload ? [inSeconds(payload.delay)] : []
      events.push([name, payload.observations, ...delay])
    },
  }
  return { events, observer }
}

function exhaustionIn(outcome: Outcome<unknown>): PollingExhaustedError {
  if (outcome.kind !== 'failure' || !PollingExhaustedError.is(outcome.error))
    throw new Error('Expected a polling exhausted error')
  return outcome.error
}

it('observes at once, then a second after each observation, until one is accepted', async () => {
  const policy = poll({ until: (value) => value === 3 })
  for (const entry of [policy, compose(policy)]) {
    const time = createVirtualClock()
    const log = createPollLog()
    const observed: unknown[] = []
    const result = entry.execute(
      async ({ attempt }) => {
        observed.push([attempt.type, inSeconds(attempt.startedAt)])
        await time.sleep(Duration.seconds(2))
        return attempt.number
      },
      { semantics, runtime: { time }, observers: [log.observer] },
    )
    await time.advanceByAsync(Duration.seconds(20))
    expect(await result).toBe(3)
    expect(observed).toEqual([
      ['initial', 0],
      ['repeat', 3],
      ['repeat', 6],
    ])
    expect(log.events).toEqual([
      ['scheduled', 1, 1],
      ['scheduled', 2, 1],
      ['satisfied', 3],
    ])
  }
})

it('fails with the last value once 30 observations leave the condition unmet', async () => {
  const time = createVirtualClock()
  const log = createPollLog()
  const result = poll({ until: () => false }).executeOutcome(
    async ({ attempt }) => {
      await time.sleep(Duration.seconds(1))
      return `secret ${attempt.number}`
    },
    { semantics, runtime: { time }, observers: [log.observer] },
  )
  await time.advanceByAsync(Duration.minutes(2))
  const outcome = await result
  expect(outcome).toMatchObject({ kind: 'failure', failureSource: 'policy' })
  const error = exhaustionIn(outcome)
  expect(error.code).toBe('ERR_POLLING_EXHAUSTED')
  expect(error.name).toBe('PollingExhaustedError')
  expect(error.lastValue).toBe('secret 30')
  expect(error.observations).toBe(30)
  // Thirty observations of a second each, with a second between them.
  expect(inSeconds(error.elapsed)).toBe(59)
  expect(error.message).not.toContain('secret')
  expect(log.events.at(-1)).toEqual(['exhausted', 30])
})

it('rejects unsafe repetition with the attempt behind it, before any wait', async () => {
  const time = createVirtualClock()
  const log = createPollLog()
  let calls = 0
  const outcome = await poll({ until: () => false }).executeOutcome(() => ++calls, {
    semantics: nonIdempotent(),
    runtime: { time },
    observers: [log.observer],
  })
  if (outcome.kind !== 'rejected' || !UnsafeRepetitionError.is(outcome.error))
    throw new Error('Expected an unsafe repetition error')
  expect(outcome.error.reason).toBe('prior-completion')
  expect(outcome.error.priorOutcome).toMatchObject({ kind: 'success', value: 1 })
  expect(calls).toBe(1)
  expect(log.events).toEqual([])
})

it('needs no permission to repeat when the first observation decides', async () => {
  const options = { semantics: nonIdempotent() }
  expect(await poll({ until: () => true }).execute(() => 'paid', options)).toBe('paid')
  const outcome = await poll({ until: () => false, maxObservations: 1 }).executeOutcome(
    () => 'pending',
    options,
  )
  expect(exhaustionIn(outcome).lastValue).toBe('pending')
})

it('refuses to overlap work that outlived the observation it follows', async () => {
  const time = createVirtualClock()
  const pending = Promise.withResolvers<string>()
  const handle = compose(poll({ until: () => false }), fallback('cached'), timeout('1s')).start(
    () => pending.promise,
    { semantics: idempotent(), runtime: { time } },
  )
  await time.advanceByAsync(Duration.seconds(1))
  const outcome = await handle.outcome
  if (outcome.kind !== 'rejected' || !UnsafeRepetitionError.is(outcome.error))
    throw new Error('Expected an unsafe repetition error')
  expect(outcome.error.reason).toBe('unsafe-overlap')
  pending.resolve('late')
  await handle.quiescence
})

it('spaces observations by an interval or a schedule', async () => {
  for (const [spacing, expected] of [
    [{ interval: '2s' }, [0, 2, 4]],
    [{ interval: Duration.seconds(2) }, [0, 2, 4]],
    [{ schedule: linear({ initial: '1s', increment: '1s' }) }, [0, 1, 3]],
    [{ schedule: immediate() }, [0, 0, 0]],
  ] as const) {
    const time = createVirtualClock()
    const starts: number[] = []
    const result = poll({ until: (value) => value === 3, ...spacing }).execute(
      ({ attempt }) => {
        starts.push(inSeconds(attempt.startedAt))
        return attempt.number
      },
      { semantics, runtime: { time } },
    )
    await time.advanceByAsync(Duration.seconds(10))
    expect(await result).toBe(3)
    expect(starts).toEqual(expected)
  }
})

it('is exhausted when the schedule stops, having given it the unmet values', async () => {
  const inputs: unknown[] = []
  const schedule = immediate()
    .while(({ input }) => {
      inputs.push(input)
      return true
    })
    .limit(2)
  const log = createPollLog()
  const outcome = await poll({ until: () => false, schedule }).executeOutcome(
    ({ attempt }) => attempt.number,
    { semantics, observers: [log.observer] },
  )
  expect(exhaustionIn(outcome)).toMatchObject({ lastValue: 3, observations: 3 })
  // The limit stops before consulting the rest of the schedule again.
  expect(inputs).toEqual([1, 2])
  expect(log.events.at(-1)).toEqual(['exhausted', 3])
})

it('accepts the last permitted observation', async () => {
  const seen: unknown[] = []
  const policy = poll({
    maxObservations: 2,
    interval: '0s',
    until(value, context) {
      seen.push([value, context.operation.name])
      return value === 2
    },
  })
  expect(await policy.execute(({ attempt }) => attempt.number, { semantics, name: 'job' })).toBe(2)
  expect(seen).toEqual([
    [1, 'job'],
    [2, 'job'],
  ])
})

it('observes past the default limit when unlimited, until the deadline expires', async () => {
  const time = createVirtualClock()
  const log = createPollLog()
  const pipeline = compose(
    deadline('99500ms'),
    poll({ until: () => false, maxObservations: Infinity }),
  )
  const result = pipeline.executeOutcome(({ attempt }) => attempt.number, {
    semantics,
    runtime: { time },
    observers: [log.observer],
  })
  await time.advanceByAsync(Duration.minutes(2))
  const outcome = await result
  expect(outcome.kind).toBe('timeout')
  if (outcome.kind === 'timeout') expect(DeadlineExceededError.is(outcome.error)).toBe(true)
  expect(log.events.at(-1)).toEqual(['scheduled', 100, 1])
})

it('yields to runtime timers during unlimited immediate polling', async () => {
  const time = createVirtualClock()
  const reason = new Error('shutdown')
  let calls = 0
  const handle = poll({
    until: () => false,
    maxObservations: Infinity,
    schedule: immediate(),
  }).start(
    () => {
      // Keep a missing yield from starving the test runner forever.
      if (++calls === 2000) throw new Error('unexpected completion')
    },
    { semantics, runtime: { time } },
  )
  await new Promise<void>((resolve) => {
    setTimeout(resolve, 0)
  })
  expect(time.pendingTimerCount).toBe(1)
  handle.cancel(reason)
  expect(await handle.outcome).toMatchObject({ kind: 'cancelled', error: reason })
  await handle.quiescence
})

it('returns the first unsuccessful outcome unchanged without consulting the condition', async () => {
  const error = new Error('offline')
  const log = createPollLog()
  const checked: unknown[] = []
  const policy = poll({
    interval: '0s',
    until(value) {
      checked.push(value)
      return false
    },
  })
  const outcome = await policy.executeOutcome(
    ({ attempt }) => {
      if (attempt.number === 2) throw error
      return attempt.number
    },
    { semantics, observers: [log.observer] },
  )
  expect(outcome).toMatchObject({ kind: 'failure', failureSource: 'application', error })
  expect(checked).toEqual([1])
  expect(log.events).toEqual([['scheduled', 1, 0]])
})

it('gives each observation its own retry limit, and counts it once', async () => {
  const types: string[] = []
  const log = createPollLog()
  const pipeline = compose(
    poll({ until: (value) => value === 9, interval: '0s' }),
    retry({ schedule: immediate() }),
  )
  const value = await pipeline.execute(
    ({ attempt }) => {
      types.push(attempt.type)
      if (attempt.number % 3 !== 0) throw new Error('transient')
      return attempt.number
    },
    { semantics, observers: [log.observer] },
  )
  expect(value).toBe(9)
  const retries = ['retry', 'retry']
  expect(types).toEqual(['initial', ...retries, 'repeat', ...retries, 'repeat', ...retries])
  expect(log.events).toEqual([
    ['scheduled', 1, 0],
    ['scheduled', 2, 0],
    ['satisfied', 3],
  ])
})

it('ends with the original error once an inner retry gives up', async () => {
  const error = new Error('offline')
  let calls = 0
  const pipeline = compose(poll({ until: () => true }), retry({ schedule: immediate() }))
  const outcome = await pipeline.executeOutcome(
    () => {
      calls++
      throw error
    },
    { semantics },
  )
  expect(outcome).toMatchObject({ kind: 'failure', failureSource: 'application', error })
  expect(calls).toBe(3)
})

it('lets a fallback recover exhaustion, which an outer retry leaves alone', async () => {
  let calls = 0
  const pending = poll({ until: () => false, maxObservations: 2, interval: '0s' })
  const pipeline = compose(fallback('unknown'), retry({ schedule: immediate() }), pending)
  const value = await pipeline.execute(
    () => {
      calls++
      return 'pending'
    },
    { semantics },
  )
  expect(value).toBe('unknown')
  expect(calls).toBe(2)
})

it('continues at once after a plain answer and awaits promises and foreign thenables', async () => {
  async function trace(answer: boolean | PromiseLike<boolean>) {
    const log: string[] = []
    const policy = poll({
      schedule: immediate().while(() => {
        log.push('schedule')
        return false
      }),
      until() {
        void Promise.resolve().then(() => log.push('microtask'))
        return answer
      },
    })
    await policy.executeOutcome(() => 1, { semantics })
    return log
  }
  expect(await trace(false)).toEqual(['schedule', 'microtask'])
  expect(await trace(Promise.resolve(false))).toEqual(['microtask', 'schedule'])
  const resolved = Promise.resolve(false)
  // oxlint-disable-next-line unicorn/no-thenable -- Foreign callback result.
  expect(await trace({ then: resolved.then.bind(resolved) })).toEqual(['microtask', 'schedule'])
})

it('starts the delay once an asynchronous condition has answered', async () => {
  const time = createVirtualClock()
  const starts: number[] = []
  const policy = poll({
    async until(value) {
      await time.sleep(Duration.seconds(3))
      return value === 2
    },
  })
  const result = policy.execute(
    ({ attempt }) => {
      starts.push(inSeconds(attempt.startedAt))
      return attempt.number
    },
    { semantics, runtime: { time } },
  )
  await time.advanceByAsync(Duration.seconds(10))
  await result
  expect(starts).toEqual([0, 4])
})

it('lets an observer of the schedule event cancel before the wait', async () => {
  const time = createVirtualClock()
  const controller = new AbortController()
  const reason = new Error('observer')
  const observer: LifecycleObserver<PollEvent> = {
    types: ['policy.custom.poll.scheduled'],
    onEvent: () => controller.abort(reason),
  }
  let calls = 0
  const outcome = await poll({ until: () => false }).executeOutcome(() => ++calls, {
    semantics,
    signal: controller.signal,
    runtime: { time },
    observers: [observer],
  })
  expect(outcome).toMatchObject({ kind: 'cancelled', error: reason })
  expect(calls).toBe(1)
  expect(time.pendingTimerCount).toBe(0)
})

it('leaves out the time that observers of exhaustion take', async () => {
  const time = createVirtualClock()
  const observer: LifecycleObserver<PollEvent> = {
    types: ['policy.custom.poll.exhausted'],
    onEvent: () => time.advanceBy(Duration.seconds(5)),
  }
  const outcome = await poll({ until: () => false, maxObservations: 1 }).executeOutcome(() => 1, {
    semantics,
    runtime: { time },
    observers: [observer],
  })
  expect(inSeconds(exhaustionIn(outcome).elapsed)).toBe(0)
})

it('treats a thrown or rejected condition as a policy exception', async () => {
  const error = new Error('predicate')
  for (const until of [
    () => {
      throw error
    },
    () => Promise.reject(error),
  ]) {
    const outcome = await poll({ until }).executeOutcome(() => 1, { semantics })
    expect(outcome).toMatchObject({ kind: 'failure', failureSource: 'policy-exception', error })
  }
})

it('interrupts work, the condition or a wait, by cancellation or deadline', async () => {
  for (const stage of ['work', 'condition', 'wait']) {
    for (const kind of ['cancelled', 'timeout']) {
      const time = createVirtualClock()
      const pending = Promise.withResolvers<boolean>()
      const reason = new Error('cancelled')
      const log = createPollLog()
      let calls = 0
      const pipeline = compose(
        deadline('500ms'),
        poll({ until: () => (stage === 'condition' ? pending.promise : false) }),
      )
      const handle = pipeline.start(
        () => {
          calls++
          return stage === 'work' ? pending.promise : true
        },
        { semantics, runtime: { time }, observers: [log.observer] },
      )
      await time.advanceByAsync(Duration.milliseconds(1))
      if (kind === 'cancelled') handle.cancel(reason)
      else await time.advanceByAsync(Duration.seconds(1))
      const outcome = await handle.outcome
      expect(outcome.kind).toBe(kind)
      if (outcome.kind === 'cancelled') expect(outcome.error).toBe(reason)
      // A late answer changes nothing.
      pending.resolve(true)
      await handle.quiescence
      expect(time.pendingTimerCount).toBe(0)
      expect(calls).toBe(1)
      expect(log.events).toEqual(stage === 'wait' ? [['scheduled', 1, 1]] : [])
    }
  }
})

it('gives concurrent and nested invocations their own counts, schedules and clocks', async () => {
  const time = createVirtualClock()
  const policy = poll({
    until: () => false,
    maxObservations: 3,
    schedule: linear({ initial: '1s', increment: '1s' }),
  })
  async function run(entry: Pick<typeof policy, 'executeOutcome'>, delay: number) {
    await time.sleep(Duration.seconds(delay))
    const outcome = await entry.executeOutcome(({ attempt }) => attempt.number, {
      semantics,
      runtime: { time },
    })
    const { lastValue, observations, elapsed } = exhaustionIn(outcome)
    return [lastValue, observations, inSeconds(elapsed)]
  }
  const all = Promise.all([run(policy, 0), run(policy, 1), run(compose(policy), 2)])
  await time.advanceByAsync(Duration.seconds(10))
  expect(await all).toEqual(Array.from({ length: 3 }, () => [3, 3, 3]))

  // The inner policy observes twice for each of the outer observations.
  const twice = poll({ until: (value) => Number(value) % 2 === 0, interval: '0s' })
  const outer = poll({ until: (value) => value === 4, interval: '0s' })
  expect(await compose(outer, twice).execute(({ attempt }) => attempt.number, { semantics })).toBe(
    4,
  )
})

it('measures elapsed time from its own start, not from the start of the operation', async () => {
  const time = createVirtualClock()
  const error = new Error('transient')
  const polling = poll({ until: () => false, maxObservations: 2 })
  const pipeline = compose(retry({ schedule: fixed('10s') }), polling)
  const result = pipeline.executeOutcome(
    ({ attempt }) => {
      if (attempt.number === 1) throw error
      return attempt.number
    },
    { semantics, runtime: { time } },
  )
  await time.advanceByAsync(Duration.minutes(1))
  expect(inSeconds(exhaustionIn(await result).elapsed)).toBe(1)
})

it('recognizes its error across package copies', () => {
  const error = new PollingExhaustedError({
    lastValue: null,
    observations: 1,
    elapsed: Duration.zero,
  })
  expect(ResilienceError.is(error)).toBe(true)
  expect(Object.getOwnPropertySymbols(error)).toEqual([])
  class ForeignPollingExhaustedError extends Error {
    get [Symbol.for('@resiliencejs/PollingExhaustedError')](): true {
      return true
    }
  }
  expect(PollingExhaustedError.is(new ForeignPollingExhaustedError())).toBe(true)
  const lookalike = Object.assign(new Error('polling'), { code: 'ERR_POLLING_EXHAUSTED' })
  for (const value of [undefined, null, 'ERR_POLLING_EXHAUSTED', lookalike])
    expect(PollingExhaustedError.is(value)).toBe(false)
})

it('rejects invalid options before running work', () => {
  const until = () => true
  for (const options of [
    undefined,
    null,
    3,
    [],
    {},
    { until: true },
    { until, interval: 1000 },
    { until, interval: '1s', schedule: fixed('1s') },
    { until, schedule: {} },
    { until, schedule: immediate },
    { until, instance: 2 },
  ]) {
    // @ts-expect-error JavaScript callers can supply invalid configuration.
    expect(() => poll(options)).toThrow(TypeError)
  }
  for (const maxObservations of [0, -1, 1.5, -Infinity, Number.MAX_SAFE_INTEGER + 1, NaN])
    expect(() => poll({ until, maxObservations })).toThrow(RangeError)
  expect(() => poll({ until, interval: 'soon' })).toThrow(RangeError)
})

it('requires explicit semantics before starting work', () => {
  // @ts-expect-error JavaScript callers can omit the declaration.
  expect(() => poll({ until: () => true }).start(() => 1)).toThrow(TypeError)
})
