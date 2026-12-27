import { describe, expect, it } from '@fixture/test-runner'
import { DeadlineExceededError } from '@resiliencejs/cancellation'
import {
  compose,
  definePolicy,
  defineTransform,
  failure,
  idempotent,
  keyedIdempotent,
  rejected,
  RejectionError,
  nonIdempotent,
  readOnly,
  success,
} from '@resiliencejs/execution'
import { createRecordingObserver, type RecordingObserver } from '@resiliencejs/execution/testing'
import { fixed, immediate } from '@resiliencejs/schedule'
import { Deadline, Duration } from '@resiliencejs/time'
import { createVirtualClock } from '@resiliencejs/time/testing'
import { aggregateErrors, deadline, retry, timeout } from '../src/index.js'

const semantics = readOnly()

function retryEvents({ events }: RecordingObserver) {
  return events.filter((event) => event.type.startsWith('policy.custom.retry.'))
}

it('gives concurrent calls independent jittered delays and three attempts each', async () => {
  const time = createVirtualClock()
  const policy = retry()
  const runtime = { time, random: { next: () => 0.5 } }
  const run = async () => {
    const starts: bigint[] = []
    const errors: Error[] = []
    const caught = await policy
      .execute(
        ({ attempt }) => {
          starts.push(attempt.startedAt.nanoseconds)
          const error = new Error('offline')
          errors.push(error)
          throw error
        },
        { runtime, semantics },
      )
      .catch((error: unknown) => error)
    expect(caught).toBe(errors[2])
    expect(starts).toEqual([0n, 50_000_000n, 150_000_000n])
  }
  const both = Promise.all([run(), run()])
  await time.advanceByAsync(Duration.seconds(1))
  await both
})

const fail = new Error('unavailable')
const offline = () => {
  throw fail
}

it('retries classified values until a permanent failure', async () => {
  let calls = 0
  const outcome = await retry({
    schedule: immediate(),
    maxAttempts: 2,
    exhaustion: aggregateErrors(),
  }).executeOutcome(
    () => {
      if (++calls === 1) return 503
      throw fail
    },
    {
      semantics,
      classifiers: [
        (result) => ({ retryability: result.kind === 'success' ? 'retryable' : 'non-retryable' }),
      ],
    },
  )
  expect(calls).toBe(2)
  expect(outcome).toMatchObject({ kind: 'failure', error: fail })
})

it('preserves an uncertain effect and explains suppression before scheduling', async () => {
  const recorder = createRecordingObserver()
  const result = retry({ maxAttempts: 1, exhaustion: aggregateErrors() }).execute(offline, {
    semantics: nonIdempotent(),
    observers: [recorder],
  })
  expect(await result.catch((error: unknown) => error)).toBe(fail)
  expect(retryEvents(recorder)).toMatchObject([
    {
      type: 'policy.custom.retry.suppressed',
      payload: { attempts: 1, reason: 'unknown-completion' },
    },
  ])
})

it('reports scheduled delays and exhaustion at either local limit', async () => {
  for (const options of [
    { schedule: immediate().limit(1) },
    { schedule: immediate(), maxAttempts: 2 },
  ]) {
    const recorder = createRecordingObserver()
    await retry(options).executeOutcome(offline, { semantics, observers: [recorder] })
    expect(retryEvents(recorder)).toMatchObject([
      {
        type: 'policy.custom.retry.scheduled',
        payload: { attempts: 1, delay: Duration.nanoseconds(0) },
      },
      { type: 'policy.custom.retry.exhausted', payload: { attempts: 2 } },
    ])
  }
})

it('counts continuation calls locally even when nested', async () => {
  let calls = 0
  const policy = retry({ schedule: immediate() })
  await compose(policy, policy).executeOutcome(
    () => {
      calls++
      throw fail
    },
    { semantics },
  )
  expect(calls).toBe(9)
})

it('allows unlimited attempts without a deadline or signal until the schedule stops', async () => {
  let calls = 0
  const result = retry({ maxAttempts: Infinity, schedule: immediate().limit(5) }).execute(
    () => {
      calls++
      throw fail
    },
    { semantics },
  )
  expect(await result.catch((error: unknown) => error)).toBe(fail)
  expect(calls).toBe(6)
})

it('rejects limits other than positive safe integers and Infinity', () => {
  for (const maxAttempts of [0, -1, 1.5, -Infinity, Number.MAX_SAFE_INTEGER + 1, NaN])
    expect(() => retry({ maxAttempts })).toThrow(RangeError)
})

it('selects fulfilled responses immediately or after a promise or foreign thenable', async () => {
  async function trace(result: boolean | PromiseLike<boolean>) {
    const log: string[] = []
    const policy = retry({
      schedule: immediate().while(() => {
        log.push('schedule')
        return true
      }),
      when(outcome, context) {
        if (outcome.kind !== 'success' || outcome.value !== 503) return false
        log.push(context.operation.name ?? '')
        void Promise.resolve().then(() => log.push('microtask'))
        return result
      },
    })
    expect(
      await policy.execute(({ attempt }) => (attempt.number === 1 ? 503 : 200), {
        semantics,
        name: 'read',
      }),
    ).toBe(200)
    return log
  }
  expect(await trace(true)).toEqual(['read', 'schedule', 'microtask'])
  expect(await trace(Promise.resolve(true))).toEqual(['read', 'microtask', 'schedule'])
  const resolved = Promise.resolve(true)
  // oxlint-disable-next-line unicorn/no-thenable -- Foreign callback result.
  expect(await trace({ then: resolved.then.bind(resolved) })).toEqual([
    'read',
    'microtask',
    'schedule',
  ])
})

it('treats a thrown or rejected predicate as a policy exception', async () => {
  const error = new Error('predicate')
  for (const when of [
    () => {
      throw error
    },
    () => Promise.reject(error),
  ]) {
    const outcome = await retry({ when }).executeOutcome(() => 1, { semantics })
    expect(outcome).toMatchObject({ kind: 'failure', failureSource: 'policy-exception', error })
  }
})

it('interrupts work, predicate evaluation or backoff with the original reason', async () => {
  for (const stage of ['work', 'predicate', 'backoff']) {
    const time = createVirtualClock()
    const pending = Promise.withResolvers<boolean>()
    const reason = new Error('cancelled')
    const recorder = createRecordingObserver()
    let calls = 0
    const handle = retry({
      schedule: fixed('1s'),
      when: () => (stage === 'predicate' ? pending.promise : true),
    }).start(
      () => {
        calls++
        return stage === 'work' ? pending.promise : false
      },
      { semantics, runtime: { time }, observers: [recorder] },
    )
    await time.advanceByAsync(Duration.milliseconds(1))
    expect(time.pendingTimerCount).toBe(stage === 'backoff' ? 1 : 0)
    handle.cancel(reason)
    const outcome = await handle.outcome
    expect(outcome.kind).toBe('cancelled')
    if (outcome.kind === 'cancelled') expect(outcome.error).toBe(reason)
    pending.resolve(true)
    await handle.quiescence
    expect(time.pendingTimerCount).toBe(0)
    expect(calls).toBe(1)
    expect(retryEvents(recorder).length).toBe(stage === 'backoff' ? 1 : 0)
  }
})

it('retries a downstream timeout but stops at the inherited deadline', async () => {
  for (const maxAttempts of [2, Infinity]) {
    const time = createVirtualClock()
    const second = Duration.seconds(1)
    const limited = definePolicy({
      name: 'limited',
      wrap: (_, next) => next({ deadline: Deadline.after(second, time) }),
    })
    let calls = 0
    let exhausted = false
    const policy = retry({
      schedule: immediate(),
      maxAttempts,
      exhaustion() {
        exhausted = true
        return fail
      },
    })
    const handle = compose(policy, limited).start(
      () => {
        calls++
        return time.sleep(Duration.seconds(3))
      },
      { semantics, runtime: { time }, deadline: Deadline.after(Duration.seconds(2), time) },
    )
    await time.advanceByAsync(Duration.seconds(2))
    expect((await handle.outcome).kind).toBe('timeout')
    expect(calls).toBe(2)
    await time.advanceByAsync(Duration.seconds(2))
    await handle.quiescence
    expect(exhausted).toBe(false)
  }
})

it('passes through policy errors and rejections', async () => {
  for (const supply of [() => failure(fail), () => rejected(new RejectionError()), offline]) {
    let calls = 0
    const downstream = definePolicy({
      name: 'downstream',
      wrap: () => {
        calls++
        return Promise.resolve(supply())
      },
    })
    await compose(retry({ schedule: immediate() }), downstream).executeOutcome(offline, {
      semantics,
    })
    expect(calls).toBe(1)
  }
})

it('requires explicit semantics before starting work', () => {
  // @ts-expect-error JavaScript callers can omit the declaration.
  expect(() => retry().start(offline)).toThrow(TypeError)
})

it('rejects invalid options before running work', () => {
  for (const options of [
    false,
    1,
    [],
    { when: true },
    { exhaustion: true },
    { schedule: {} },
    { instance: 2 },
    { onOutstanding: 'ignore' },
  ]) {
    // @ts-expect-error JavaScript callers can supply invalid configuration.
    expect(() => retry(options)).toThrow(TypeError)
  }
})

it('maps a retryable value at either limit to the exact domain error', async () => {
  for (const options of [
    { schedule: immediate().limit(1) },
    { schedule: immediate(), maxAttempts: 2 },
  ]) {
    const unavailable = new Error('unavailable')
    const seen: unknown[] = []
    const result = await retry({
      ...options,
      exhaustion({ outcome, attempts }, context) {
        seen.push([outcome, attempts, context.operation.name])
        return unavailable
      },
    }).executeOutcome(() => 503, {
      semantics,
      name: 'read',
      classifiers: [() => ({ retryability: 'retryable' })],
    })
    expect(seen).toMatchObject([
      [{ kind: 'success', value: 503, classification: { retryability: 'retryable' } }, 2, 'read'],
    ])
    expect(result).toMatchObject({ kind: 'failure', failureSource: 'policy' })
    if (result.kind === 'failure') expect(result.error).toBe(unavailable)
  }
})

it('keeps nested aggregates in local call order across concurrent executions', async () => {
  const policy = retry({
    maxAttempts: 2,
    schedule: immediate(),
    when: () => true,
    exhaustion: aggregateErrors(),
  })
  const nested = compose(policy, policy)
  async function run() {
    const errors: Error[] = []
    const caught = await nested
      .execute(
        () => {
          const error = new Error('offline')
          errors.push(error)
          throw error
        },
        { semantics },
      )
      .catch((error: unknown) => error)
    if (!(caught instanceof AggregateError)) throw new Error('Expected outer aggregate')
    expect(caught.errors.length).toBe(2)
    const inner: unknown[] = caught.errors
    const [first, second] = inner
    if (!(first instanceof AggregateError && second instanceof AggregateError))
      throw new Error('Expected inner aggregates')
    expect(first.errors.length).toBe(2)
    expect(second.errors.length).toBe(2)
    expect(first.errors[0]).toBe(errors[0])
    expect(first.errors[1]).toBe(errors[1])
    expect(second.errors[0]).toBe(errors[2])
    expect(second.errors[1]).toBe(errors[3])
  }
  await Promise.all([run(), run()])
})

it('aggregates only errors and keeps the last value when there are none', async () => {
  const policy = retry({ schedule: immediate(), when: () => true, exhaustion: aggregateErrors() })
  expect(await policy.execute(({ attempt }) => attempt.number, { semantics })).toBe(3)
  const caught = await policy
    .execute(
      ({ attempt }) => {
        if (attempt.number === 1) throw fail
        if (attempt.number === 2) throw 'offline'
        return 503
      },
      { semantics },
    )
    .catch((error: unknown) => error)
  if (!(caught instanceof AggregateError)) throw new Error('Expected aggregate')
  expect(caught.errors.length).toBe(1)
  expect(caught.errors[0]).toBe(fail)
})

it('distinguishes asynchronous domain errors from unexpected handler exceptions', async () => {
  const domain = new Error('service unavailable')
  const resolved = Promise.resolve(domain)
  // oxlint-disable-next-line unicorn/no-thenable -- Foreign callback result.
  for (const result of [resolved, { then: resolved.then.bind(resolved) }]) {
    const outcome = await retry({ maxAttempts: 1, exhaustion: () => result }).executeOutcome(
      offline,
      { semantics },
    )
    expect(outcome).toMatchObject({ failureSource: 'policy' })
    if (outcome.kind === 'failure') expect(outcome.error).toBe(domain)
  }
  for (const exhaustion of [offline, () => Promise.reject(fail)]) {
    const outcome = await retry({ maxAttempts: 1, exhaustion }).executeOutcome(offline, {
      semantics,
    })
    expect(outcome).toMatchObject({ failureSource: 'policy-exception', error: fail })
  }
})

it('preserves cancellation while waiting for an exhaustion handler', async () => {
  const started = Promise.withResolvers<void>()
  const pending = Promise.withResolvers<Error>()
  const handle = retry({
    maxAttempts: 1,
    exhaustion() {
      started.resolve()
      return pending.promise
    },
  }).start(offline, { semantics })
  await started.promise
  const reason = new Error('cancelled')
  handle.cancel(reason)
  const outcome = await handle.outcome
  expect(outcome.kind).toBe('cancelled')
  if (outcome.kind === 'cancelled') expect(outcome.error).toBe(reason)
  pending.resolve(fail)
  await handle.quiescence
})

it('recognizes errors independently of their prototype chain', async () => {
  const original = new Error('offline')
  Object.setPrototypeOf(original, null)
  const lookalike: unknown = Object.create(Error.prototype)
  const caught = await retry({
    schedule: immediate(),
    maxAttempts: 2,
    exhaustion: aggregateErrors(),
  })
    .execute(
      ({ attempt }) => {
        throw attempt.number === 1 ? original : lookalike
      },
      { semantics },
    )
    .catch((error: unknown) => error)
  if (!(caught instanceof AggregateError)) throw new Error('Expected aggregate')
  expect(caught.errors.length).toBe(1)
  expect(caught.errors[0]).toBe(original)
})

it('yields repeatedly to runtime timers and lets external cancellation interrupt immediate retries', async () => {
  const time = createVirtualClock()
  const controller = new AbortController()
  const reason = new Error('shutdown')
  let calls = 0
  const handle = retry({
    maxAttempts: Infinity,
    schedule: immediate(),
    when: (outcome) => Promise.resolve(outcome.kind === 'failure'),
  }).start(
    () => {
      // Keep a missing yield from starving the test runner forever.
      if (++calls === 2000) return 'unexpected completion'
      throw fail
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
  expect(time.pendingTimerCount).toBe(0)
})

describe('outstanding work', () => {
  const second = Duration.seconds(1)
  const waiting = retry({ onOutstanding: 'wait', schedule: immediate() })

  /** Work that ignores cancellation until the test settles each submission. */
  function payment() {
    const submissions: PromiseWithResolvers<string>[] = []
    const work = () => {
      const submission = Promise.withResolvers<string>()
      submissions.push(submission)
      return submission.promise
    }
    return { submissions, work }
  }

  it('returns a late success without submitting again', async () => {
    for (const declared of [idempotent(), keyedIdempotent('order-1'), nonIdempotent()]) {
      const time = createVirtualClock()
      const recorder = createRecordingObserver()
      const { submissions, work } = payment()
      const handle = compose(waiting, timeout('1s')).start(work, {
        semantics: declared,
        runtime: { time },
        observers: [recorder],
      })
      await time.advanceByAsync(Duration.seconds(5))
      expect(handle.outstandingWork).toBe(1)
      submissions[0]?.resolve('paid')
      expect(await handle.outcome).toMatchObject({ kind: 'success', value: 'paid' })
      expect(submissions.length).toBe(1)
      expect(retryEvents(recorder)).toEqual([])
      await handle.quiescence
    }
  })

  it('keeps the timeout by default and explains the suppression', async () => {
    for (const options of [{}, { onOutstanding: 'suppress' }] as const) {
      const time = createVirtualClock()
      const recorder = createRecordingObserver()
      const { submissions, work } = payment()
      const handle = compose(retry(options), timeout('1s')).start(work, {
        semantics: idempotent(),
        runtime: { time },
        observers: [recorder],
      })
      await time.advanceByAsync(second)
      expect((await handle.outcome).kind).toBe('timeout')
      expect(retryEvents(recorder)).toMatchObject([
        {
          type: 'policy.custom.retry.suppressed',
          payload: { attempts: 1, reason: 'unsafe-overlap' },
        },
      ])
      submissions[0]?.resolve('paid')
      await handle.quiescence
      expect((await handle.outcome).kind).toBe('timeout')
      expect(submissions.length).toBe(1)
    }
  })

  it('keeps the timeout after a late failure and retries only if that is now safe', async () => {
    for (const { declared, classification, event, calls } of [
      { declared: idempotent(), classification: {}, event: { type: 'scheduled' }, calls: 2 },
      {
        declared: nonIdempotent(),
        classification: { completionCertainty: 'not-completed' },
        event: { type: 'scheduled' },
        calls: 2,
      },
      {
        declared: nonIdempotent(),
        classification: {},
        event: { type: 'suppressed', reason: 'unknown-completion' },
        calls: 1,
      },
    ] as const) {
      const time = createVirtualClock()
      const recorder = createRecordingObserver()
      const { submissions, work } = payment()
      const handle = compose(waiting, timeout('1s')).start(work, {
        semantics: declared,
        runtime: { time },
        observers: [recorder],
        classifiers: [(outcome) => (outcome.kind === 'failure' ? classification : {})],
      })
      await time.advanceByAsync(second)
      expect(submissions.length).toBe(1)
      submissions[0]?.reject(fail)
      await time.advanceByAsync(Duration.zero)
      expect(submissions.length).toBe(calls)
      submissions[1]?.resolve('paid')
      expect((await handle.outcome).kind).toBe(calls === 2 ? 'success' : 'timeout')
      const { type, ...payload } = event
      expect(retryEvents(recorder)).toMatchObject([
        { type: `policy.custom.retry.${type}`, payload: { attempts: 1, ...payload } },
      ])
      await handle.quiescence
    }
  })

  it('treats work that stops when asked as a timeout', async () => {
    const time = createVirtualClock()
    let calls = 0
    const handle = compose(
      retry({
        onOutstanding: 'wait',
        schedule: immediate(),
        when: ({ kind }) => kind === 'timeout',
      }),
      timeout('1s'),
    ).start(
      ({ signal }) => {
        calls++
        return time.sleep(Duration.seconds(5), signal)
      },
      { semantics: idempotent(), runtime: { time } },
    )
    await time.advanceByAsync(Duration.seconds(3))
    expect((await handle.outcome).kind).toBe('timeout')
    expect(calls).toBe(3)
    await handle.quiescence
  })

  it('retries a late value that the predicate rejects', async () => {
    const time = createVirtualClock()
    const { submissions, work } = payment()
    const result = compose(
      retry({
        onOutstanding: 'wait',
        schedule: immediate(),
        when: (outcome) =>
          outcome.kind === 'timeout' || (outcome.kind === 'success' && outcome.value === 'busy'),
      }),
      timeout('1s'),
    ).execute(work, { semantics: idempotent(), runtime: { time } })
    await time.advanceByAsync(second)
    submissions[0]?.resolve('busy')
    await time.advanceByAsync(Duration.zero)
    submissions[1]?.resolve('paid')
    expect(await result).toBe('paid')
    expect(submissions.length).toBe(2)
  })

  it('uses a late result that arrives while the predicate is pending', async () => {
    for (const declared of [idempotent(), nonIdempotent()]) {
      const time = createVirtualClock()
      const { submissions, work } = payment()
      const selected = Promise.withResolvers<boolean>()
      const result = compose(
        retry({
          onOutstanding: 'wait',
          schedule: immediate(),
          when: (outcome) => outcome.kind === 'timeout' && selected.promise,
        }),
        timeout('1s'),
      ).execute(work, { semantics: declared, runtime: { time } })
      await time.advanceByAsync(second)
      submissions[0]?.resolve('paid')
      await time.advanceByAsync(Duration.zero)
      selected.resolve(true)
      expect(await result).toBe('paid')
      expect(submissions.length).toBe(1)
    }
  })

  it('waits for the last permitted attempt without starting another', async () => {
    const time = createVirtualClock()
    const recorder = createRecordingObserver()
    const { submissions, work } = payment()
    const handle = compose(retry({ onOutstanding: 'wait', maxAttempts: 1 }), timeout('1s')).start(
      work,
      { semantics: idempotent(), runtime: { time }, observers: [recorder] },
    )
    await time.advanceByAsync(second)
    submissions[0]?.reject(fail)
    expect((await handle.outcome).kind).toBe('timeout')
    expect(retryEvents(recorder)).toMatchObject([
      { type: 'policy.custom.retry.exhausted', payload: { attempts: 1 } },
    ])
  })

  it('stops waiting on cancellation or an enclosing deadline', async () => {
    for (const kind of ['cancelled', 'timeout'] as const) {
      const time = createVirtualClock()
      const recorder = createRecordingObserver()
      const { submissions, work } = payment()
      const handle = compose(deadline('5s'), waiting, timeout('1s')).start(work, {
        semantics: idempotent(),
        runtime: { time },
        observers: [recorder],
      })
      await time.advanceByAsync(Duration.seconds(2))
      const reason = new Error('stop')
      if (kind === 'cancelled') handle.cancel(reason)
      else await time.advanceByAsync(Duration.seconds(3))
      const outcome = await handle.outcome
      expect(outcome.kind).toBe(kind)
      if (outcome.kind === 'cancelled') expect(outcome.error).toBe(reason)
      expect(handle.outstandingWork).toBe(1)
      submissions[0]?.resolve('paid')
      await handle.quiescence
      expect((await handle.outcome).kind).toBe(kind)
      expect(submissions.length).toBe(1)
      expect(retryEvents(recorder)).toEqual([])
      expect(time.pendingTimerCount).toBe(0)
    }
  })

  it('applies the exhaustion strategy only once the wait yields no late success', async () => {
    const unavailable = new Error('unavailable')
    for (const late of ['success', 'failure'] as const) {
      const time = createVirtualClock()
      const seen: unknown[] = []
      const { submissions, work } = payment()
      const mapped = retry({
        onOutstanding: 'wait',
        maxAttempts: 1,
        exhaustion({ outcome, attempts }) {
          seen.push([outcome.kind, attempts])
          return unavailable
        },
      })
      const result = compose(mapped, timeout('1s')).executeOutcome(work, {
        semantics: idempotent(),
        runtime: { time },
      })
      await time.advanceByAsync(second)
      expect(seen).toEqual([])
      if (late === 'success') submissions[0]?.resolve('paid')
      else submissions[0]?.reject(fail)
      expect(await result).toMatchObject(
        late === 'success'
          ? { kind: 'success', value: 'paid' }
          : { kind: 'failure', error: unavailable },
      )
      expect(seen).toEqual(late === 'success' ? [] : [['timeout', 1]])
    }
  })

  it('aggregates one timeout for each call that failed late', async () => {
    const time = createVirtualClock()
    const { submissions, work } = payment()
    const collecting = retry({
      onOutstanding: 'wait',
      maxAttempts: 2,
      schedule: immediate(),
      exhaustion: aggregateErrors(),
    })
    const result = compose(collecting, timeout('1s')).executeOutcome(work, {
      semantics: idempotent(),
      runtime: { time },
    })
    await time.advanceByAsync(second)
    submissions[0]?.reject(fail)
    await time.advanceByAsync(second)
    submissions[1]?.reject(fail)
    const outcome = await result
    if (outcome.kind !== 'failure' || !(outcome.error instanceof AggregateError))
      throw new Error('Expected an aggregate')
    expect(outcome.error.errors.map((error) => DeadlineExceededError.is(error))).toEqual([
      true,
      true,
    ])
  })

  it('keeps waiting between unlimited attempts until one succeeds late', async () => {
    const time = createVirtualClock()
    const { submissions, work } = payment()
    const unlimited = retry({
      onOutstanding: 'wait',
      maxAttempts: Infinity,
      schedule: immediate(),
      when: (outcome) => Promise.resolve(outcome.kind === 'timeout'),
    })
    const handle = compose(unlimited, timeout('1s')).start(work, {
      semantics: idempotent(),
      runtime: { time },
    })
    // Enough calls to include a pause that yields to host timers.
    for (let call = 0; call < 100; call++) {
      await time.advanceByAsync(second)
      expect(submissions.length).toBe(call + 1)
      submissions[call]?.reject(fail)
      await time.advanceByAsync(Duration.zero)
    }
    await time.advanceByAsync(second)
    submissions[100]?.resolve('paid')
    expect(await handle.outcome).toMatchObject({ kind: 'success', value: 'paid' })
    await handle.quiescence
    expect(submissions.length).toBe(101)
    expect(time.pendingTimerCount).toBe(0)
  })

  it('ends the wait quietly after a policy translated the timeout into a failure', async () => {
    const translating = definePolicy({
      name: 'translating',
      async wrap(_context, next) {
        const outcome = await next()
        return outcome.kind === 'timeout' ? failure(fail) : outcome
      },
    })
    const persistent = retry({ onOutstanding: 'wait', when: ({ kind }) => kind === 'failure' })
    const time = createVirtualClock()
    const recorder = createRecordingObserver()
    const { submissions, work } = payment()
    const handle = compose(deadline('5s'), persistent, translating, timeout('1s')).start(work, {
      semantics: idempotent(),
      runtime: { time },
      observers: [recorder],
    })
    await time.advanceByAsync(Duration.seconds(5))
    expect((await handle.outcome).kind).toBe('timeout')
    expect(retryEvents(recorder)).toEqual([])
    submissions[0]?.resolve('paid')
    await handle.quiescence
    expect(submissions.length).toBe(1)
  })

  it('never returns a late success that skipped a transformation', async () => {
    const measuring = defineTransform<string, number>({
      name: 'measuring',
      async wrap(_context, next) {
        const outcome = await next()
        return outcome.kind === 'success' ? success(outcome.value.length) : outcome
      },
    })
    for (const { declared, position, expected, calls } of [
      { declared: idempotent(), position: 'outside', expected: 8, calls: 2 },
      { declared: nonIdempotent(), position: 'outside', expected: 'timeout', calls: 1 },
      { declared: nonIdempotent(), position: 'inside', expected: 4, calls: 1 },
    ] as const) {
      const time = createVirtualClock()
      const recorder = createRecordingObserver()
      const { submissions, work } = payment()
      const pipeline =
        position === 'outside'
          ? compose(waiting, measuring, timeout('1s'))
          : compose(measuring, waiting, timeout('1s'))
      const result = pipeline.executeOutcome(work, {
        semantics: declared,
        runtime: { time },
        observers: [recorder],
      })
      await time.advanceByAsync(second)
      submissions[0]?.resolve('paid')
      await time.advanceByAsync(Duration.zero)
      submissions[1]?.resolve('repeated')
      const outcome = await result
      expect(outcome.kind === 'success' ? outcome.value : outcome.kind).toBe(expected)
      expect(submissions.length).toBe(calls)
      if (expected === 'timeout') {
        expect(retryEvents(recorder)).toMatchObject([
          {
            type: 'policy.custom.retry.suppressed',
            payload: { attempts: 1, reason: 'prior-completion' },
          },
        ])
      }
    }
  })

  it('keeps a newer failure instead of an older late one', async () => {
    const time = createVirtualClock()
    const { submissions, work } = payment()
    // Repeats after the timed-out attempt finishes, leaving its result unreported.
    const patient = definePolicy({
      name: 'patient',
      async wrap(_context, next) {
        await next({ deadline: Deadline.after(second, time) })
        await time.sleep(second)
        return next()
      },
    })
    const newer = new Error('newer')
    const result = compose(
      retry({ onOutstanding: 'wait', maxAttempts: 1 }),
      patient,
    ).executeOutcome(work, { semantics: idempotent(), runtime: { time } })
    await time.advanceByAsync(second)
    submissions[0]?.reject(new Error('older'))
    await time.advanceByAsync(second)
    submissions[1]?.reject(newer)
    expect(await result).toMatchObject({ kind: 'failure', error: newer })
  })

  it('retries at once when attempts can safely overlap', async () => {
    const time = createVirtualClock()
    const { submissions, work } = payment()
    const handle = compose(waiting, timeout('1s')).start(work, { semantics, runtime: { time } })
    await time.advanceByAsync(second)
    expect(submissions.length).toBe(2)
    submissions[1]?.resolve('paid')
    expect(await handle.outcome).toMatchObject({ kind: 'success', value: 'paid' })
    submissions[0]?.resolve('late')
    await handle.quiescence
  })
})
