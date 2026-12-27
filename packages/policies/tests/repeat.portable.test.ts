import { expect, it } from '@fixture/test-runner'
import { DeadlineExceededError } from '@resiliencejs/cancellation'
import {
  compose,
  definePolicy,
  idempotent,
  nonIdempotent,
  readOnly,
  rejected,
  RejectionError,
  UnsafeRepetitionError,
  type Outcome,
} from '@resiliencejs/execution'
import { createRecordingObserver, type RecordingObserver } from '@resiliencejs/execution/testing'
import { fixed, immediate, linear } from '@resiliencejs/schedule'
import { Deadline, Duration } from '@resiliencejs/time'
import { createVirtualClock } from '@resiliencejs/time/testing'
import { fallback, repeat, retry, timeout } from '../src/index.js'

const semantics = readOnly()

/** The local call count and any delay of each repeat event, in order. */
function repeatEvents({ events }: RecordingObserver) {
  return events.flatMap((event) =>
    event.type.startsWith('policy.custom.repeat.') && 'payload' in event
      ? [[event.type.replace('policy.custom.repeat.', ''), event.payload]]
      : [],
  )
}

function refusalIn(outcome: Outcome<unknown>): UnsafeRepetitionError {
  if (outcome.kind !== 'rejected' || !UnsafeRepetitionError.is(outcome.error))
    throw new Error('Expected an unsafe repetition error')
  return outcome.error
}

it('counts the first call and returns the last result without waiting', async () => {
  const policy = repeat({ times: 3 })
  for (const entry of [policy, compose(policy)]) {
    const time = createVirtualClock()
    const recorder = createRecordingObserver()
    const types: string[] = []
    const value = await entry.execute(
      ({ attempt }) => {
        types.push(attempt.type)
        return attempt.number
      },
      { semantics, runtime: { time }, observers: [recorder] },
    )
    expect(value).toBe(3)
    expect(types).toEqual(['initial', 'repeat', 'repeat'])
    expect(repeatEvents(recorder)).toEqual([
      ['scheduled', { calls: 1, delay: Duration.zero }],
      ['scheduled', { calls: 2, delay: Duration.zero }],
      ['completed', { calls: 3 }],
    ])
  }
})

it('stops on the first result that a predicate accepts, and returns that result', async () => {
  const seen: unknown[] = []
  const until = repeat({
    until(value, context) {
      seen.push([value, context.operation.name])
      return value === 3
    },
  })
  expect(await until.execute(({ attempt }) => attempt.number, { semantics, name: 'read' })).toBe(3)
  expect(seen).toEqual([
    [1, 'read'],
    [2, 'read'],
    [3, 'read'],
  ])
  const whilst = repeat({ while: (value) => value !== 3 })
  expect(await whilst.execute(({ attempt }) => attempt.number, { semantics })).toBe(3)
})

it('stops at the count even if the predicate never accepts a result', async () => {
  const checked: unknown[] = []
  const policy = repeat({
    times: 2,
    until(value) {
      checked.push(value)
      return false
    },
  })
  expect(await policy.execute(({ attempt }) => attempt.number, { semantics })).toBe(2)
  // The count already decides the last call.
  expect(checked).toEqual([1])
})

it('continues at once after a plain answer and awaits promises and foreign thenables', async () => {
  async function trace(answer: boolean | PromiseLike<boolean>) {
    const log: string[] = []
    const policy = repeat({
      schedule: immediate().while(() => {
        log.push('schedule')
        return false
      }),
      while() {
        void Promise.resolve().then(() => log.push('microtask'))
        return answer
      },
    })
    await policy.execute(() => 1, { semantics })
    return log
  }
  expect(await trace(true)).toEqual(['schedule', 'microtask'])
  expect(await trace(Promise.resolve(true))).toEqual(['microtask', 'schedule'])
  const resolved = Promise.resolve(true)
  // oxlint-disable-next-line unicorn/no-thenable -- Foreign callback result.
  expect(await trace({ then: resolved.then.bind(resolved) })).toEqual(['microtask', 'schedule'])
})

it('makes an immediate call in the same turn as the decision, as retry does', async () => {
  const log: string[] = []
  const schedule = immediate().while(() => {
    log.push('schedule')
    void Promise.resolve().then(() => log.push('microtask'))
    return true
  })
  for (const policy of [
    repeat({ times: 2, schedule }),
    retry({ maxAttempts: 2, schedule, when: () => true }),
  ]) {
    log.length = 0
    await policy.execute(() => log.push('call'), { semantics })
    expect(log).toEqual(['call', 'schedule', 'call', 'microtask'])
  }
})

it('measures an interval or schedule from the end of each call', async () => {
  for (const [spacing, expected] of [
    [{ interval: '1s' }, [0, 3, 6]],
    [{ interval: Duration.seconds(1) }, [0, 3, 6]],
    [{ schedule: linear({ initial: '1s', increment: '1s' }) }, [0, 3, 7]],
  ] as const) {
    const time = createVirtualClock()
    const starts: number[] = []
    const result = repeat({ times: 3, ...spacing }).execute(
      async ({ attempt }) => {
        starts.push(Number(attempt.startedAt.nanoseconds) / 1e9)
        await time.sleep(Duration.seconds(2))
      },
      { semantics, runtime: { time } },
    )
    await time.advanceByAsync(Duration.seconds(20))
    await result
    expect(starts).toEqual(expected)
  }
})

it('accepts a schedule as the only limit and gives it each result', async () => {
  const inputs: unknown[] = []
  const schedule = immediate()
    .while(({ input }) => {
      inputs.push(input)
      return true
    })
    .limit(2)
  const recorder = createRecordingObserver()
  const value = await repeat({ schedule }).execute(({ attempt }) => attempt.number, {
    semantics,
    observers: [recorder],
  })
  expect(value).toBe(3)
  expect(inputs).toEqual([1, 2])
  expect(repeatEvents(recorder).at(-1)).toEqual(['completed', { calls: 3 }])
})

it('rejects invalid options before running work', () => {
  const predicate = () => true
  for (const options of [
    undefined,
    null,
    3,
    [],
    {},
    { interval: '1s' },
    { while: predicate, until: predicate },
    { times: 2, interval: '1s', schedule: fixed('1s') },
    { until: true },
    { while: 'yes' },
    { schedule: {} },
    { schedule: immediate },
    { times: 2, interval: 1000 },
    { times: 2, instance: 2 },
  ]) {
    // @ts-expect-error JavaScript callers can supply invalid configuration.
    expect(() => repeat(options)).toThrow(TypeError)
  }
  for (const times of [0, -1, 1.5, -Infinity, Number.MAX_SAFE_INTEGER + 1, NaN])
    expect(() => repeat({ times })).toThrow(RangeError)
})

it('rejects unsafe repetition with the attempt behind it, before any wait', async () => {
  const time = createVirtualClock()
  const recorder = createRecordingObserver()
  let calls = 0
  const outcome = await repeat({ times: 2, interval: '1s' }).executeOutcome(() => ++calls, {
    semantics: nonIdempotent(),
    runtime: { time },
    observers: [recorder],
  })
  const refusal = refusalIn(outcome)
  expect(refusal.reason).toBe('prior-completion')
  expect(refusal.priorOutcome).toMatchObject({ kind: 'success', value: 1 })
  expect(calls).toBe(1)
  expect(repeatEvents(recorder)).toEqual([])
})

it('names the failed attempt, not the fallback value that repeat received', async () => {
  const error = new Error('offline')
  const outcome = await compose(repeat({ times: 2 }), fallback('cached')).executeOutcome(
    () => {
      throw error
    },
    { semantics: nonIdempotent() },
  )
  const refusal = refusalIn(outcome)
  expect(refusal.reason).toBe('unknown-completion')
  expect(refusal.priorOutcome).toMatchObject({ kind: 'failure', error })
})

it('refuses to overlap work that outlived the call it repeats', async () => {
  const time = createVirtualClock()
  const pending = Promise.withResolvers<string>()
  const handle = compose(repeat({ times: 2 }), fallback('cached'), timeout('1s')).start(
    () => pending.promise,
    { semantics: idempotent(), runtime: { time } },
  )
  await time.advanceByAsync(Duration.seconds(1))
  const outcome = await handle.outcome
  const refusal = refusalIn(outcome)
  expect(refusal.reason).toBe('unsafe-overlap')
  expect(refusal.priorOutcome).toBe(undefined)
  pending.resolve('late')
  await handle.quiescence
})

it('allows non-idempotent work when no other call is needed', async () => {
  for (const policy of [
    repeat({ times: 1 }),
    repeat({ until: () => true }),
    repeat({ schedule: immediate().limit(0) }),
  ])
    expect(await policy.execute(() => 'paid', { semantics: nonIdempotent() })).toBe('paid')
})

it('returns the first unsuccessful outcome unchanged', async () => {
  const error = new Error('offline')
  const recorder = createRecordingObserver()
  let calls = 0
  const outcome = await repeat({ times: 3 }).executeOutcome(
    () => {
      if (++calls === 2) throw error
      return calls
    },
    { semantics, observers: [recorder] },
  )
  expect(outcome).toMatchObject({ kind: 'failure', failureSource: 'application', error })
  expect(calls).toBe(2)
  expect(repeatEvents(recorder)).toEqual([['scheduled', { calls: 1, delay: Duration.zero }]])

  const refusal = new RejectionError()
  const refusing = definePolicy({
    name: 'refusing',
    wrap: () => Promise.resolve(rejected(refusal)),
  })
  const refused = await compose(repeat({ times: 3 }), refusing).executeOutcome(() => 1, {
    semantics,
  })
  expect(refused).toMatchObject({ kind: 'rejected', error: refusal })
})

it('treats a thrown or rejected predicate as a policy exception', async () => {
  const error = new Error('predicate')
  for (const until of [
    () => {
      throw error
    },
    () => Promise.reject(error),
  ]) {
    const outcome = await repeat({ until }).executeOutcome(() => 1, { semantics })
    expect(outcome).toMatchObject({ kind: 'failure', failureSource: 'policy-exception', error })
  }
})

it('interrupts work, predicate evaluation or a wait with the original reason', async () => {
  const policy = (until: () => boolean | Promise<boolean>) => repeat({ until, interval: '1s' })
  for (const stage of ['work', 'predicate', 'wait']) {
    for (const composed of [false, true]) {
      const time = createVirtualClock()
      const pending = Promise.withResolvers<boolean>()
      const reason = new Error('cancelled')
      const recorder = createRecordingObserver()
      let calls = 0
      const built = policy(() => (stage === 'predicate' ? pending.promise : false))
      const handle = (composed ? compose(built) : built).start(
        () => {
          calls++
          return stage === 'work' ? pending.promise : true
        },
        { semantics, runtime: { time }, observers: [recorder] },
      )
      await time.advanceByAsync(Duration.milliseconds(1))
      expect(time.pendingTimerCount).toBe(stage === 'wait' ? 1 : 0)
      handle.cancel(reason)
      const outcome = await handle.outcome
      expect(outcome.kind).toBe('cancelled')
      if (outcome.kind === 'cancelled') expect(outcome.error).toBe(reason)
      pending.resolve(true)
      await handle.quiescence
      expect(time.pendingTimerCount).toBe(0)
      expect(calls).toBe(1)
      expect(repeatEvents(recorder).map(([type]) => type)).toEqual(
        stage === 'wait' ? ['scheduled'] : [],
      )
    }
  }
})

it('ends a wait at the inherited deadline', async () => {
  const time = createVirtualClock()
  let calls = 0
  const result = repeat({ times: Infinity, interval: '2s' }).executeOutcome(() => ++calls, {
    semantics,
    runtime: { time },
    deadline: Deadline.after(Duration.seconds(3), time),
  })
  await time.advanceByAsync(Duration.seconds(3))
  const outcome = await result
  expect(outcome.kind).toBe('timeout')
  if (outcome.kind === 'timeout') expect(DeadlineExceededError.is(outcome.error)).toBe(true)
  expect(calls).toBe(2)
})

it('gives concurrent and nested invocations their own counts and schedules', async () => {
  const time = createVirtualClock()
  const policy = repeat({ times: 3, schedule: linear({ initial: '1s', increment: '1s' }) })
  async function run(entry: Pick<typeof policy, 'execute'>) {
    const starts: number[] = []
    await entry.execute(
      ({ attempt }) => {
        starts.push(Number(attempt.startedAt.nanoseconds) / 1e9)
      },
      { semantics, runtime: { time } },
    )
    return starts
  }
  const composed = compose(policy)
  const all = Promise.all([policy, policy, composed, composed].map(run))
  await time.advanceByAsync(Duration.seconds(10))
  expect(await all).toEqual(Array.from({ length: 4 }, () => [0, 1, 3]))
  const twice = repeat({ times: 2 })
  expect(await compose(twice, twice).execute(({ attempt }) => attempt.number, { semantics })).toBe(
    4,
  )
})

it('counts a call that an inner retry recovers once', async () => {
  const types: string[] = []
  const pipeline = compose(repeat({ times: 2 }), retry({ schedule: immediate() }))
  await pipeline.execute(
    ({ attempt }) => {
      types.push(attempt.type)
      if (attempt.number % 2 === 1) throw new Error('transient')
    },
    { semantics },
  )
  expect(types).toEqual(['initial', 'retry', 'repeat', 'retry'])
})

it('yields to runtime timers so that cancellation can end unlimited immediate repetition', async () => {
  const time = createVirtualClock()
  const controller = new AbortController()
  const reason = new Error('shutdown')
  let calls = 0
  const handle = repeat({ times: Infinity, while: () => Promise.resolve(true) }).start(
    () => {
      // Keep a missing yield from starving the test runner forever.
      if (++calls === 2000) throw new Error('unexpected completion')
    },
    { semantics, signal: controller.signal, runtime: { time } },
  )
  let previous = 0
  for (let turn = 0; turn < 3; turn++) {
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 0)
    })
    expect(time.pendingTimerCount).toBe(1)
    expect(calls).toBeGreaterThan(previous)
    previous = calls
    if (turn === 2) controller.abort(reason)
    else time.advanceBy(Duration.zero)
  }
  const outcome = await handle.outcome
  expect(outcome.kind).toBe('cancelled')
  if (outcome.kind === 'cancelled') expect(outcome.error).toBe(reason)
  await handle.quiescence
  expect(calls).toBe(previous)
})

it('requires explicit semantics before starting work', () => {
  // @ts-expect-error JavaScript callers can omit the declaration.
  expect(() => repeat({ times: 2 }).start(() => 1)).toThrow(TypeError)
})

it('collects every result in order, including the one that stops it', async () => {
  const policy = repeat({ times: 3, collect: true })
  const recorder = createRecordingObserver()
  const options = { semantics, observers: [recorder] }
  expect(await policy.execute(({ attempt }) => attempt.number, options)).toEqual([1, 2, 3])
  expect(repeatEvents(recorder).at(-1)).toEqual(['completed', { calls: 3 }])
  expect(await compose(policy).execute(({ attempt }) => attempt.number, { semantics })).toEqual([
    1, 2, 3,
  ])
  const early = repeat({ times: 5, until: (value) => value === 2, collect: true })
  expect(await early.execute(({ attempt }) => attempt.number, { semantics })).toEqual([1, 2])
})

it('keeps only the latest results, in order, even without a limit on calls', async () => {
  const collect = { limit: 3 }
  for (const [calls, expected] of [
    [2, [1, 2]],
    [3, [1, 2, 3]],
    [4, [2, 3, 4]],
    [8, [6, 7, 8]],
  ] as const) {
    const policy = repeat({ times: Infinity, until: (value) => value === calls, collect })
    expect(await policy.execute(({ attempt }) => attempt.number, { semantics })).toEqual(expected)
  }
  const latest = repeat({ schedule: immediate().limit(4), collect: { limit: 1 } })
  expect(await latest.execute(({ attempt }) => attempt.number, { semantics })).toEqual([5])
})

it('discards collected results on failure and unsafe repetition', async () => {
  const error = new Error('offline')
  for (const collect of [true, { limit: 2 }] as const) {
    const policy = repeat({ times: 4, collect })
    const failed = await policy.executeOutcome(
      ({ attempt }) => {
        if (attempt.number === 3) throw error
        return attempt.number
      },
      { semantics },
    )
    expect(failed).toMatchObject({ kind: 'failure', failureSource: 'application', error })
    expect('value' in failed).toBe(false)
    const refused = await policy.executeOutcome(() => 'paid', { semantics: nonIdempotent() })
    expect(refusalIn(refused).reason).toBe('prior-completion')
  }
})

it('discards collected results when cancelled or out of time', async () => {
  for (const ending of ['cancelled', 'timeout'] as const) {
    const time = createVirtualClock()
    const reason = new Error('shutdown')
    let calls = 0
    const handle = repeat({ times: 5, interval: '2s', collect: true }).start(() => ++calls, {
      semantics,
      runtime: { time },
      deadline: Deadline.after(Duration.seconds(3), time),
    })
    await time.advanceByAsync(Duration.milliseconds(2500))
    expect(calls).toBe(2)
    if (ending === 'cancelled') handle.cancel(reason)
    await time.advanceByAsync(Duration.seconds(1))
    const outcome = await handle.outcome
    expect(outcome.kind).toBe(ending)
    if (outcome.kind === 'cancelled') expect(outcome.error).toBe(reason)
    expect('value' in outcome).toBe(false)
    await handle.quiescence
  }
})

it('discards collected results when the terminating call cancels the operation', async () => {
  const controller = new AbortController()
  const reason = new Error('shutdown')
  const outcome = await repeat({ times: 2, collect: true }).executeOutcome(
    ({ attempt }) => {
      if (attempt.number === 2) controller.abort(reason)
      return attempt.number
    },
    { semantics, signal: controller.signal },
  )
  expect(outcome.kind).toBe('cancelled')
  if (outcome.kind === 'cancelled') expect(outcome.error).toBe(reason)
})

it('collects separately for each concurrent or nested invocation', async () => {
  const time = createVirtualClock()
  const policy = repeat({ times: 4, interval: '1s', collect: { limit: 2 } })
  const run = (name: string) =>
    policy.execute(({ attempt }) => `${name}${attempt.number}`, { semantics, runtime: { time } })
  const all = Promise.all(['a', 'b', 'c'].map(run))
  await time.advanceByAsync(Duration.seconds(3))
  expect(await all).toEqual([
    ['a3', 'a4'],
    ['b3', 'b4'],
    ['c3', 'c4'],
  ])
  const pairs = compose(
    repeat<number[]>({ times: 2, collect: true }),
    repeat<number>({ times: 2, collect: true }),
  )
  expect(await pairs.execute(({ attempt }) => attempt.number, { semantics })).toEqual([
    [1, 2],
    [3, 4],
  ])
})

it('passes the array or the original failure to an outer policy', async () => {
  const error = new Error('offline')
  const pipeline = compose(
    fallback(null, { when: (outcome) => outcome.kind === 'failure' && outcome.error === error }),
    timeout('1s'),
    repeat<number>({ times: 3, collect: true }),
  )
  expect(await pipeline.execute(({ attempt }) => attempt.number, { semantics })).toEqual([1, 2, 3])
  const recovered = await pipeline.execute(
    ({ attempt }) => {
      if (attempt.number === 2) throw error
      return attempt.number
    },
    { semantics },
  )
  expect(recovered).toBe(null)
})

it('collects one result for each call that an inner policy recovers', async () => {
  const pipeline = compose(
    repeat<number | string>({ times: 2, collect: true }),
    fallback('cached'),
    retry({ maxAttempts: 2, schedule: immediate() }),
  )
  const result = await pipeline.execute(
    ({ attempt }) => {
      if (attempt.number !== 2) throw new Error('offline')
      return attempt.number
    },
    { semantics },
  )
  expect(result).toEqual([2, 'cached'])
})

it('rejects collection that is unbounded or invalid', () => {
  const until = () => true
  for (const options of [
    { until, collect: true },
    { schedule: immediate().limit(2), collect: true },
    { collect: { limit: 2 } },
    { interval: '1s', collect: { limit: 2 } },
    { times: 2, collect: false },
    { times: 2, collect: null },
    { times: 2, collect: 2 },
  ]) {
    // @ts-expect-error JavaScript callers can supply invalid configuration.
    expect(() => repeat(options)).toThrow(TypeError)
  }
  expect(() => repeat({ times: Infinity, collect: true })).toThrow(RangeError)
  for (const limit of [0, -1, 1.5, Infinity, NaN, Number.MAX_SAFE_INTEGER + 1])
    expect(() => repeat({ times: 2, collect: { limit } })).toThrow(RangeError)
  // @ts-expect-error JavaScript callers can omit the limit.
  expect(() => repeat({ times: 2, collect: {} })).toThrow(RangeError)
  // @ts-expect-error An instance is a string.
  expect(() => repeat({ times: 2, collect: true, instance: 2 })).toThrow(TypeError)
})

it('reduces through the terminating success with a fresh accumulator for each invocation', async () => {
  const policy = repeat({
    until: (value) => value === 2,
    reduce: {
      initial: () => ({ sum: 0 }),
      step(total, value: number) {
        total.sum += value
        return total
      },
    },
  })
  const direct = policy.execute(({ attempt }) => attempt.number, { semantics })
  const nested = compose(policy).execute(() => 2, { semantics })
  expect(await Promise.all([direct, nested])).toEqual([{ sum: 3 }, { sum: 2 }])
})

it('steps immediately for plain values and awaits promises and foreign thenables before testing the result', async () => {
  async function trace(answer: number | PromiseLike<number>) {
    const log: string[] = []
    const policy = repeat({
      until() {
        log.push('predicate')
        return true
      },
      reduce: {
        initial: () => 0,
        step() {
          void Promise.resolve().then(() => log.push('microtask'))
          return answer
        },
      },
    })
    expect(await policy.execute(() => 1, { semantics })).toBe(1)
    return log
  }
  expect(await trace(1)).toEqual(['predicate', 'microtask'])
  const resolved = Promise.resolve(1)
  expect(await trace(resolved)).toEqual(['microtask', 'predicate'])
  // oxlint-disable-next-line unicorn/no-thenable -- Foreign callback result.
  expect(await trace({ then: resolved.then.bind(resolved) })).toEqual(['microtask', 'predicate'])
})

it('rejects incomplete reducers and combining reduction with collection', () => {
  const initial = () => 0
  const step = (total: number) => total + 1
  for (const options of [
    { times: 2, reduce: { initial } },
    { times: 2, reduce: { step } },
    { times: 2, reduce: { initial, step }, collect: true },
    { times: 2, reduce: { initial, step }, collect: { limit: 1 } },
  ]) {
    // @ts-expect-error JavaScript callers can supply invalid configuration.
    expect(() => repeat(options)).toThrow(TypeError)
  }
})

it('discards a partial reduction and preserves the source of the failure', async () => {
  const error = new Error('second call')
  for (const source of ['work', 'throw', 'reject']) {
    const policy = repeat({
      times: 3,
      reduce: {
        initial: () => Promise.resolve(0),
        step(total, value: number) {
          if (value === 2) {
            if (source === 'reject') return Promise.reject(error)
            throw error
          }
          return Promise.resolve(total + value)
        },
      },
    })
    const outcome = await policy.executeOutcome(
      ({ attempt }) => {
        if (attempt.number === 2 && source === 'work') throw error
        return attempt.number
      },
      { semantics },
    )
    expect(outcome).toMatchObject({
      kind: 'failure',
      failureSource: source === 'work' ? 'application' : 'policy-exception',
      error,
    })
  }
})

it('interrupts a pending step on cancellation or deadline without testing the predicate', async () => {
  for (const interrupt of ['cancel', 'deadline']) {
    const time = createVirtualClock()
    const pending = Promise.withResolvers<number>()
    const reason = new Error('shutdown')
    const log: string[] = []
    const handle = repeat({
      until() {
        log.push('predicate')
        return true
      },
      reduce: {
        initial: () => 0,
        step() {
          log.push('step')
          return pending.promise
        },
      },
    }).start(() => 1, {
      semantics,
      runtime: { time },
      deadline: Deadline.after(Duration.seconds(1), time),
    })
    await time.advanceByAsync(Duration.milliseconds(1))
    expect(log).toEqual(['step'])
    if (interrupt === 'cancel') handle.cancel(reason)
    else await time.advanceByAsync(Duration.seconds(1))
    const outcome = await handle.outcome
    if (interrupt === 'cancel') expect(outcome).toMatchObject({ kind: 'cancelled', error: reason })
    else expect(outcome.kind).toBe('timeout')
    pending.resolve(1)
    await handle.quiescence
    expect(log).toEqual(['step'])
  }
})
