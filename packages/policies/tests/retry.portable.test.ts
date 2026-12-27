import { expect, it } from '@fixture/test-runner'
import {
  compose,
  definePolicy,
  failure,
  rejected,
  RejectionError,
  nonIdempotent,
  readOnly,
} from '@resilience/execution'
import { createRecordingObserver, type RecordingObserver } from '@resilience/execution/testing'
import { fixed, immediate } from '@resilience/schedule'
import { Deadline, Duration } from '@resilience/time'
import { createVirtualClock } from '@resilience/time/testing'
import { retry } from '../src/index.js'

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
  const outcome = await retry({ schedule: immediate() }).executeOutcome(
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
  const result = retry({ schedule: immediate() }).execute(offline, {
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
  const time = createVirtualClock()
  const second = Duration.seconds(1)
  const limited = definePolicy({
    name: 'limited',
    wrap: (_, next) => next({ deadline: Deadline.after(second, time) }),
  })
  let calls = 0
  const handle = compose(retry({ maxAttempts: Infinity, schedule: immediate() }), limited).start(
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
  for (const options of [false, 1, [], { when: true }, { schedule: {} }, { instance: 2 }]) {
    // @ts-expect-error JavaScript callers can supply invalid configuration.
    expect(() => retry(options)).toThrow(TypeError)
  }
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
