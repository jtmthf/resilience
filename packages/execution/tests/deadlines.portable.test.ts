import { createRecordingObserver } from '../src/testing.js'
import { Deadline, Duration, WallClockInstant } from '@resiliencejs/time'
import { createVirtualClock } from '@resiliencejs/time/testing'
import { expect, it } from '@fixture/test-runner'
import { DeadlineExceededError } from '@resiliencejs/cancellation'
import {
  AttributeKey,
  type Outcome,
  compose,
  definePolicy,
  execute,
  executeOutcome,
  start,
} from '../src/index.js'

it('preserves pre-abort reasons and allocates only logical operation IDs', async () => {
  for (const reason of [new DeadlineExceededError(), { stop: true }, null]) {
    const controller = new AbortController()
    controller.abort(reason)
    let ids = 0
    let attempts = 0
    const options = { signal: controller.signal, runtime: { generateId: () => Symbol(++ids) } }
    const work = () => ++attempts
    const outcome = await executeOutcome(work, options)
    expect(outcome.kind).toBe('cancelled')
    if (outcome.kind === 'cancelled') expect(outcome.error).toBe(reason)
    await expect(compose().execute(work, options)).rejects.toBe(reason)
    expect(attempts).toBe(0)
    expect(ids).toBe(2)
  }
})

it('starts and settles a cancelled submission once without an attempt', async () => {
  const recorder = createRecordingObserver()
  const handle = start(() => 'unreachable', {
    signal: AbortSignal.abort('stop'),
    observers: [recorder],
  })
  await handle.quiescence
  expect(
    recorder.events.map((event) => [event.type, 'outcome' in event ? event.outcome : undefined]),
  ).toEqual([
    ['operation.started', undefined],
    ['operation.settled', 'cancelled'],
    ['operation.quiescent', undefined],
  ])
})

const budget = Duration.seconds(1)

it('times out uncooperative work and observes its late rejection', async () => {
  const time = createVirtualClock()
  const options = { runtime: { time }, deadline: Deadline.after(budget, time) }
  let reject!: (reason: unknown) => void
  const pending = new Promise<never>((_, fail) => {
    reject = fail
  })
  let signal!: AbortSignal
  const result = execute(({ signal: current }) => {
    signal = current
    return pending
  }, options)
  time.advanceBy(budget)
  expect(signal.aborted).toBe(true)
  await expect(result).rejects.toBe(signal.reason)
  expect(DeadlineExceededError.is(signal.reason)).toBe(true)
  reject(new Error('late'))
})

function delayedTimers() {
  const clock = createVirtualClock()
  const timers = createVirtualClock()
  const time = {
    monotonicNow: () => clock.monotonicNow(),
    wallNow: () => clock.wallNow(),
    schedule: timers.schedule.bind(timers),
    sleep: timers.sleep.bind(timers),
  }
  return { clock, timers, time }
}

it('checks completion against monotonic time even before timer delivery', async () => {
  const { clock, timers, time } = delayedTimers()
  for (const fail of [false, true]) {
    const result = await executeOutcome(
      () => {
        clock.advanceBy(budget)
        if (fail) throw new Error('late')
        return 42
      },
      { runtime: { time }, deadline: Deadline.after(budget, time) },
    )
    expect(result.kind).toBe('timeout')
    expect(timers.pendingTimerCount).toBe(0)
  }
})

it('constrains child deadlines through derived contexts on the parent timeline', async () => {
  const time = createVirtualClock()
  const deadline = Deadline.after(budget, time)
  const tied = Deadline.after(budget, time)
  const earlier = Deadline.after(Duration.nanoseconds(1n), time)
  const later = Deadline.after(Duration.seconds(2), time)
  await execute(
    async (context) => {
      const parent = context.withAttribute(new AttributeKey<string>('branch'), 'child')
      for (const requested of [tied, later, earlier]) {
        const effective = await execute((child) => child.deadline, { parent, deadline: requested })
        expect(effective).toBe(requested === earlier ? earlier : deadline)
      }
    },
    { runtime: { time }, deadline },
  )
  expect(time.pendingTimerCount).toBe(0)
})

it('skips work at expiry and ignores wall-clock corrections before expiry', async () => {
  const time = createVirtualClock()
  const options = { runtime: { time }, deadline: Deadline.after(budget, time) }
  const controller = new AbortController()
  const result = await executeOutcome(
    () => {
      time.setWallClock(WallClockInstant.fromEpochNanoseconds(99_000_000_000n))
      return 42
    },
    { ...options, signal: controller.signal },
  )
  controller.abort()
  expect(time.pendingTimerCount).toBe(0)
  time.advanceBy(budget)
  expect(result).toEqual({
    kind: 'success',
    value: 42,
    classification: {
      retryability: 'non-retryable',
      healthImpact: 'healthy',
      completionCertainty: 'completed',
    },
  })
  let calls = 0
  const expired = await executeOutcome(() => ++calls, options)
  expect(expired.kind).toBe('timeout')
  expect(calls).toBe(0)
})

it('keeps the first cancellation source through a tied child and late success', async () => {
  for (const externalFirst of [true, false]) {
    const time = createVirtualClock()
    const controller = new AbortController()
    const reason = new DeadlineExceededError()
    const deadline = Deadline.after(budget, time)
    let finish!: () => void
    const pending = new Promise<void>((resolve) => {
      finish = resolve
    })
    let child!: Promise<Outcome<void>>
    const result = compose().executeOutcome(
      (parent) => {
        child = executeOutcome(() => pending, { parent, deadline: Deadline.after(budget, time) })
        return pending
      },
      { runtime: { time }, deadline, signal: controller.signal },
    )
    if (externalFirst) controller.abort(reason)
    time.advanceBy(budget)
    controller.abort(reason)
    const outcome = await result
    const nested = await child
    finish()
    expect(outcome.kind).toBe(externalFirst ? 'cancelled' : 'timeout')
    expect(nested.kind).toBe(outcome.kind)
    if (outcome.kind !== 'success' && nested.kind !== 'success') {
      expect(nested.error).toBe(outcome.error)
      expect(outcome.error === reason).toBe(externalFirst)
    }
    expect(await result).toBe(outcome)
  }
})

it('enforces expiry before a live external abort when timer delivery lags', async () => {
  const { clock, timers, time } = delayedTimers()
  const controller = new AbortController()
  const result = executeOutcome(() => clock.sleep(Duration.seconds(2)), {
    signal: controller.signal,
    runtime: { time },
    deadline: Deadline.after(budget, time),
  })
  clock.advanceBy(budget)
  controller.abort('too late')
  expect((await result).kind).toBe('timeout')
  expect(timers.pendingTimerCount).toBe(0)
})

it('preserves the chosen outcome when releasing a deadline timer throws', async () => {
  const clock = createVirtualClock()
  const time = {
    monotonicNow: () => clock.monotonicNow(),
    wallNow: () => clock.wallNow(),
    sleep: clock.sleep.bind(clock),
    schedule(delay: Duration, callback: () => void) {
      const timer = clock.schedule(delay, callback)
      return {
        cancel() {
          timer.cancel()
          throw new Error('release failed')
        },
      }
    },
  }
  const outcome = await executeOutcome(() => 42, {
    runtime: { time },
    deadline: Deadline.after(budget, time),
  })
  expect(outcome).toEqual({
    kind: 'success',
    value: 42,
    classification: {
      retryability: 'non-retryable',
      healthImpact: 'healthy',
      completionCertainty: 'completed',
    },
  })
})

it('records only the logical operation when an observer cancels at submission', async () => {
  const controller = new AbortController()
  const recorder = createRecordingObserver()
  let calls = 0
  await executeOutcome(() => ++calls, {
    signal: controller.signal,
    observers: [
      recorder,
      {
        onEvent(event) {
          if (event.type === 'operation.started') controller.abort('stop')
        },
      },
    ],
  })
  expect(calls).toBe(0)
  expect(recorder.events.map((event) => event.type)).toEqual([
    'operation.started',
    'scope.cancelled',
    'operation.settled',
    'operation.quiescent',
  ])
  const settled = recorder.events[2]
  if (settled?.type === 'operation.settled') expect(settled.outcome).toBe('cancelled')
})

it('records a late physical success separately from the logical timeout', async () => {
  const time = createVirtualClock()
  const recorder = createRecordingObserver()
  const result = executeOutcome(() => time.sleep(Duration.seconds(2)), {
    runtime: { time },
    deadline: Deadline.after(budget, time),
    observers: [recorder],
  })
  time.advanceBy(budget)
  expect((await result).kind).toBe('timeout')
  expect(recorder.events.map((event) => event.type)).toEqual([
    'operation.started',
    'attempt.started',
    'scope.cancelled',
    'scope.cancelled',
    'operation.settled',
  ])
  await time.advanceByAsync(budget)
  expect(
    recorder.events.flatMap((event) => ('outcome' in event ? [[event.type, event.outcome]] : [])),
  ).toEqual([
    ['operation.settled', 'timeout'],
    ['attempt.settled', 'success'],
  ])
})

it('expires a quiescence wait even if its timer is delayed', async () => {
  const { clock, timers, time } = delayedTimers()
  const handle = start(() => clock.sleep(budget), { runtime: { time } })
  const waiting = handle.waitForQuiescence(budget)
  clock.advanceBy(budget)
  await handle.quiescence
  expect(await waiting).toBe(false)
  expect(timers.pendingTimerCount).toBe(0)
})

it('never settles with another outcome once the operation is interrupted', async () => {
  const forwarding = definePolicy({ name: 'forwarding', wrap: (_context, next) => next() })
  const kinds = new Set<string>()
  for (const pipeline of [compose(), compose(forwarding)]) {
    for (const expected of ['timeout', 'cancelled'] as const) {
      // Interrupt at every point from before the work returns until after settlement.
      for (let turn = 0; turn < 20; turn++) {
        const { clock, time } = delayedTimers()
        const controller = new AbortController()
        const recorder = createRecordingObserver()
        const handle = pipeline.start(() => 'value', {
          runtime: { time },
          deadline: Deadline.after(budget, time),
          signal: controller.signal,
          observers: [recorder],
        })
        for (let elapsed = 0; elapsed < turn; elapsed++) await Promise.resolve()
        const wasSettled = recorder.events.some(({ type }) => type === 'operation.settled')
        if (expected === 'timeout') clock.advanceBy(budget)
        else controller.abort('stop')
        const { kind } = await handle.outcome
        await handle.quiescence
        expect(kind).toBe(wasSettled ? 'success' : expected)
        kinds.add(kind)
      }
    }
  }
  expect(kinds).toEqual(new Set(['cancelled', 'success', 'timeout']))
})
