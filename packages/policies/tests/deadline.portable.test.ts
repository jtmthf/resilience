import { describe, expect, it } from '@fixture/test-runner'
import { DeadlineExceededError } from '@resilience/cancellation'
import { compose, definePolicy, readOnly } from '@resilience/execution'
import { createRecordingObserver } from '@resilience/execution/testing'
import { Deadline, Duration, type TimeSource } from '@resilience/time'
import { createVirtualClock, type VirtualClock } from '@resilience/time/testing'
import { deadline, timeout } from '../src/index.js'

const seconds = (count: number) => Duration.seconds(count)
const nowOn = (time: VirtualClock) => Number(time.monotonicNow().nanoseconds) / 1e9
const secondsLeft = (context: { readonly deadline: Deadline }) =>
  Number(context.deadline.remaining()?.nanoseconds) / 1e9
/** The same limit as a duration from operation start and as an existing deadline. */
const formsOf = (count: number, time: VirtualClock) => [
  deadline(seconds(count)),
  deadline(Deadline.after(seconds(count), time)),
]

describe('re-entering a time policy', () => {
  it('renews a timeout but never a relative deadline', async () => {
    for (const { limit, remaining, settledAt } of [
      { limit: timeout('5s'), remaining: [5, 5, 5], settledAt: 9 },
      // The second entry gets the last second, and the third comes after expiry.
      { limit: deadline('5s'), remaining: [4, 1], settledAt: 6 },
    ]) {
      const time = createVirtualClock()
      const observed: number[] = []
      const entering = definePolicy({
        name: 'entering',
        wrap(context, next) {
          observed.push(secondsLeft(context))
          return next()
        },
      })
      // Waits a second before each of three entries, whatever the last one returned.
      const repeating = definePolicy({
        name: 'repeating',
        async wrap(_context, next) {
          await time.sleep(seconds(1))
          await next()
          await time.sleep(seconds(1))
          await next({ attemptType: 'retry' })
          await time.sleep(seconds(1))
          return next({ attemptType: 'retry' })
        },
      })
      const outcome = compose(repeating, limit, entering).executeOutcome(
        () => time.sleep(seconds(2)),
        { runtime: { time }, semantics: readOnly({ concurrencySafe: true }) },
      )
      let finishedAt: number | undefined
      void outcome.then(() => {
        finishedAt = nowOn(time)
      })
      await time.advanceByAsync(seconds(10))
      expect([observed, finishedAt]).toEqual([remaining, settledAt])
    }
  })
})

describe('the total budget', () => {
  it('narrows an inherited deadline and never extends it', async () => {
    for (const [inherited, own, expected] of [
      [1, 2, 1],
      [2, 1, 1],
      [1, 1, 1],
    ] as const) {
      const time = createVirtualClock()
      const options = { runtime: { time } }
      const waiting = () => time.sleep(seconds(5))
      const handles = formsOf(own, time).flatMap((limited) => [
        limited.start(waiting, { ...options, deadline: Deadline.after(seconds(inherited), time) }),
        compose(deadline(seconds(inherited)), limited).start(waiting, options),
        compose(timeout(seconds(inherited)), limited).start(waiting, options),
      ])
      let settled = 0
      for (const { outcome } of handles) void outcome.then(() => settled++)
      await time.advanceByAsync(seconds(expected).subtract(Duration.nanoseconds(1)))
      expect(settled).toBe(0)
      await time.advanceByAsync(Duration.nanoseconds(1))
      expect(settled).toBe(handles.length)
      for (const { outcome } of handles) expect((await outcome).kind).toBe('timeout')
    }
  })

  it('applies an existing deadline that began before the operation', async () => {
    const time = createVirtualClock()
    const limited = deadline(Deadline.after(seconds(3), time))
    time.advanceBy(seconds(2))
    const settling = limited
      .executeOutcome(() => time.sleep(seconds(5)), { runtime: { time } })
      .then(({ kind }) => [kind, nowOn(time)])
    await time.advanceByAsync(seconds(5))
    expect(await settling).toEqual(['timeout', 3])
  })

  it('starts with each child operation but stays within the parent', async () => {
    const time = createVirtualClock()
    const limited = deadline('5s')
    const remaining = limited.execute(
      async (parent) => {
        await time.sleep(seconds(1))
        return [
          await limited.execute(secondsLeft, { parent }),
          await deadline('2s').execute(secondsLeft, { parent }),
        ]
      },
      { runtime: { time } },
    )
    await time.advanceByAsync(seconds(1))
    expect(await remaining).toEqual([4, 2])
  })

  it('leaves work unlimited when the existing deadline is', async () => {
    const effective = await deadline(Deadline.never).execute((context) => context.deadline)
    expect(effective.isUnlimited).toBe(true)
  })

  it('expires at once with nothing downstream when none is left', async () => {
    const time = createVirtualClock()
    let calls = 0
    for (const limited of [deadline('0s'), ...formsOf(0, time)]) {
      const recorder = createRecordingObserver()
      const options = { runtime: { time }, observers: [recorder] }
      const outcome = await compose(limited, timeout('1s')).executeOutcome(() => ++calls, options)
      expect(outcome.kind).toBe('timeout')
      expect((await limited.executeOutcome(() => ++calls, options)).kind).toBe('timeout')
      expect(recorder.events.filter(({ type }) => type === 'policy.entered').length).toBe(2)
    }
    expect(calls).toBe(0)
    expect(time.pendingTimerCount).toBe(0)
  })

  it('is independent for concurrent operations unless they share an existing deadline', async () => {
    for (const [form, laterKind] of [
      ['relative', 'success'],
      ['existing', 'timeout'],
    ] as const) {
      const time = createVirtualClock()
      const limited = deadline(form === 'relative' ? seconds(2) : Deadline.after(seconds(2), time))
      const run = (count: number) =>
        limited.executeOutcome(() => time.sleep(seconds(count)), { runtime: { time } })
      const first = run(5)
      await time.advanceByAsync(seconds(1))
      const later = run(1.5)
      await time.advanceByAsync(seconds(4))
      expect([(await first).kind, (await later).kind]).toEqual(['timeout', laterKind])
    }
  })
})

/** Time passes on the clock, but timers fire only when `timers` advances. */
function delayedTimers() {
  const clock = createVirtualClock()
  const timers = createVirtualClock()
  const time: TimeSource = {
    monotonicNow: () => clock.monotonicNow(),
    wallNow: () => clock.wallNow(),
    schedule: timers.schedule.bind(timers),
    sleep: timers.sleep.bind(timers),
  }
  return { clock, timers, time }
}

describe('expiry', () => {
  it('settles at once while uncooperative work stays outstanding', async () => {
    const time = createVirtualClock()
    let signal: AbortSignal | undefined
    const handle = deadline('1s').start(
      (context) => {
        signal = context.signal
        return time.sleep(seconds(3))
      },
      { runtime: { time } },
    )
    await time.advanceByAsync(seconds(1))
    const outcome = await handle.outcome
    expect(outcome.kind === 'timeout' && DeadlineExceededError.is(outcome.error)).toBe(true)
    expect(signal?.aborted).toBe(true)
    expect(handle.outstandingWork).toBe(1)
    await time.advanceByAsync(seconds(2))
    await handle.quiescence
    expect(handle.outstandingWork).toBe(0)
    expect(time.pendingTimerCount).toBe(0)
  })

  it('applies before a delayed timer is delivered', async () => {
    const { clock, timers, time } = delayedTimers()
    for (const relative of [true, false]) {
      const limited = deadline(relative ? '1s' : Deadline.after(seconds(1), clock))
      let calls = 0
      const kinds: string[] = []
      const twice = definePolicy({
        name: 'twice',
        async wrap(_context, next) {
          kinds.push((await next()).kind)
          const outcome = await next({ attemptType: 'retry' })
          kinds.push(outcome.kind)
          return outcome
        },
      })
      await compose(twice, limited).executeOutcome(
        () => {
          calls++
          clock.advanceBy(seconds(1))
        },
        { runtime: { time }, semantics: readOnly() },
      )
      expect(kinds).toEqual(['timeout', 'timeout'])
      expect(calls).toBe(1)
      expect(timers.pendingTimerCount).toBe(0)
    }
  })

  it('settles once when its timer is delivered late', async () => {
    for (const finishesFirst of [true, false]) {
      const { clock, timers, time } = delayedTimers()
      const handle = deadline('1s').start(() => clock.sleep(seconds(finishesFirst ? 2 : 5)), {
        runtime: { time },
      })
      let kind: string | undefined
      void handle.outcome.then((outcome) => {
        kind = outcome.kind
      })
      await clock.advanceByAsync(seconds(3))
      expect(kind).toBe(finishesFirst ? 'timeout' : undefined)
      await timers.advanceByAsync(seconds(1))
      expect(kind).toBe('timeout')
      await clock.advanceByAsync(seconds(2))
      await handle.quiescence
      expect(timers.pendingTimerCount).toBe(0)
    }
  })

  it('interrupts a wait between attempts and starts no other', async () => {
    const time = createVirtualClock()
    let calls = 0
    const waiting = definePolicy({
      name: 'waiting',
      async wrap({ signal }, next) {
        await next()
        await time.sleep(seconds(5), signal)
        return next({ attemptType: 'retry' })
      },
    })
    const settling = compose(deadline('2s'), waiting)
      .executeOutcome(() => ++calls, { runtime: { time }, semantics: readOnly() })
      .then(({ kind }) => [kind, nowOn(time)])
    await time.advanceByAsync(seconds(10))
    expect(await settling).toEqual(['timeout', 2])
    expect(calls).toBe(1)
    expect(time.pendingTimerCount).toBe(0)
  })

  it('yields to a cancellation as a spent deadline is entered', async () => {
    const reason = { stop: true }
    const controller = new AbortController()
    let calls = 0
    const outcome = await deadline('0s').executeOutcome(() => ++calls, {
      signal: controller.signal,
      observers: [
        {
          onEvent({ type }) {
            if (type === 'policy.entered') controller.abort(reason)
          },
        },
      ],
    })
    expect(outcome.kind === 'cancelled' && outcome.error).toBe(reason)
    expect(calls).toBe(0)
  })

  it('preserves an earlier cancellation and its reason', async () => {
    const reason = { stop: true }
    for (const [count, cancelledBeforeEntry] of [
      [0, true],
      [1, true],
      [1, false],
    ] as const) {
      const time = createVirtualClock()
      const controller = new AbortController()
      if (cancelledBeforeEntry) controller.abort(reason)
      const results = formsOf(count, time).flatMap((limited) =>
        [limited, compose(limited)].map((form) =>
          form.executeOutcome(() => time.sleep(seconds(5)), {
            runtime: { time },
            signal: controller.signal,
          }),
        ),
      )
      controller.abort(reason)
      await time.advanceByAsync(seconds(1))
      for (const outcome of await Promise.all(results)) {
        expect(outcome.kind).toBe('cancelled')
        if (outcome.kind === 'cancelled') expect(outcome.error).toBe(reason)
      }
    }
  })
})

describe('direct execution', () => {
  it('runs work through start, execute and executeOutcome', async () => {
    const limited = deadline('1s')
    expect(await limited.execute(() => Promise.resolve('value'))).toBe('value')
    const outcome = await limited.executeOutcome(() => 'value')
    expect(outcome.kind === 'success' && outcome.value).toBe('value')
    const handle = limited.start(() => 'value')
    expect((await handle.outcome).kind).toBe('success')
    await handle.quiescence
  })
})

describe('configuration', () => {
  it('identifies the policy in lifecycle events', async () => {
    const recorder = createRecordingObserver()
    const pipeline = compose(deadline('2s', { instance: 'request' }), deadline('1s'))
    await pipeline.execute(() => 'value', { observers: [recorder] })
    expect(
      recorder.events.flatMap((event) =>
        event.type === 'policy.entered' ? [[event.policyName, event.policyInstance]] : [],
      ),
    ).toEqual([
      ['deadline', 'request'],
      ['deadline', undefined],
    ])
  })

  it('returns an immutable policy', () => {
    expect(Object.isFrozen(deadline('1s'))).toBe(true)
  })

  it('rejects invalid duration text and values of the wrong type', () => {
    for (const text of ['', 'nonsense', '-1s', '100']) {
      expect(() => deadline(text)).toThrow(RangeError)
    }
    for (const invalid of [100, undefined, null, {}] as unknown[]) {
      expect(() => deadline(invalid as string)).toThrow(TypeError)
    }
    const invalid: unknown = 100
    expect(() => deadline('1s', { instance: invalid as string })).toThrow(TypeError)
  })

  it('refuses an existing deadline from another clock before starting work', async () => {
    const time = createVirtualClock()
    const foreign = deadline(Deadline.after(seconds(1), createVirtualClock()))
    let calls = 0
    const outcome = await foreign.executeOutcome(() => ++calls, { runtime: { time } })
    expect(outcome.kind === 'failure' && outcome.failureSource).toBe('policy-exception')
    expect(outcome.kind === 'failure' && outcome.error instanceof RangeError).toBe(true)
    expect(calls).toBe(0)
  })
})
