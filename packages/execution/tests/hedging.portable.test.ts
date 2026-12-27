import { describe, expect, it } from '@fixture/test-runner'
import { CancellationError } from '@resiliencejs/cancellation'
import { Deadline, Duration } from '@resiliencejs/time'
import { createVirtualClock } from '@resiliencejs/time/testing'
import {
  AttributeKey,
  compose,
  definePolicy,
  rejected,
  RejectionError,
  UnsafeRepetitionError,
  type AttemptContext,
  type ClassifiedOutcome,
  type LifecycleEvent,
  type OperationSemantics,
} from '../src/index.js'
import { createRecordingObserver } from '../src/testing.js'

const ms = (value: number) => Duration.milliseconds(value)
const readOnly: OperationSemantics = { kind: 'read-only' }

/** Work that ignores cancellation until the test finishes each submission. */
function controlledWork() {
  const submissions: {
    readonly context: AttemptContext
    resolve(value: string): void
    reject(error: unknown): void
  }[] = []
  const work = (context: AttemptContext) =>
    new Promise<string>((resolve, reject) => {
      submissions.push({ context, resolve, reject })
    })
  return { submissions, work }
}

/** Hedges after a delay, returning the first success or else the initial outcome. */
const hedging = (delay: Duration) =>
  definePolicy({
    name: 'hedging',
    async wrap({ runtime, signal }, next) {
      const initial = next()
      const early = await Promise.race([initial, runtime.time.sleep(delay, signal)])
      if (early) return early
      const hedge = next({ attemptType: 'hedge' })
      const first = await Promise.race([initial, hedge])
      if (first.kind === 'success') return first
      const other = await (first === (await initial) ? hedge : initial)
      return other.kind === 'success' ? other : initial
    },
  })

/** Each event with its time in milliseconds and what identifies its attempt. */
const trace = (events: readonly LifecycleEvent[]) =>
  events.map((event) => {
    const at = Number(event.at.nanoseconds / 1_000_000n)
    if (event.type === 'attempt.started') {
      return [at, event.type, event.attemptNumber, event.attemptType]
    }
    if (event.type === 'attempt.settled') {
      return [at, event.type, event.attemptNumber, event.outcome, event.late]
    }
    return [at, event.type]
  })

describe('selecting a winner', () => {
  it('returns the first success and drains a loser that ignores cancellation', async () => {
    for (const [initialEnds, hedgeEnds, loserFails] of [
      [150, 400, false],
      [150, 400, true],
      [400, 150, false],
      [400, 150, true],
    ] as const) {
      const time = createVirtualClock()
      const recorder = createRecordingObserver()
      const winner = initialEnds < hedgeEnds ? 1 : 2
      const loser = 3 - winner
      const contexts: AttemptContext[] = []
      const released: [number, bigint][] = []
      const handle = compose(hedging(ms(100))).start(
        async (context) => {
          const { number } = context.attempt
          contexts.push(context)
          context.defer(() => {
            released.push([number, time.monotonicNow().nanoseconds / 1_000_000n])
          })
          const end = number === 1 ? initialEnds : hedgeEnds
          await time.sleep(ms(number === 1 ? end : end - 100))
          if (number === loser && loserFails) throw new Error('lost')
          return `attempt ${number}`
        },
        { runtime: { time }, semantics: readOnly, observers: [recorder] },
      )
      await time.advanceByAsync(ms(200))
      const outcome = await handle.outcome
      expect(outcome.kind === 'success' && outcome.value).toBe(`attempt ${winner}`)
      expect(contexts[loser - 1]?.signal.aborted).toBe(true)
      expect(handle.outstandingWork).toBe(1)
      expect(released).toEqual([[winner, 150n]])

      await time.advanceByAsync(ms(200))
      await handle.quiescence
      expect(handle.outstandingWork).toBe(0)
      expect(released).toEqual([
        [winner, 150n],
        [loser, 400n],
      ])
      expect(await handle.outcome).toBe(outcome)
      expect(trace(recorder.events)).toEqual([
        [0, 'operation.started'],
        [0, 'policy.entered'],
        [0, 'attempt.started', 1, 'initial'],
        [100, 'attempt.started', 2, 'hedge'],
        [150, 'attempt.settled', winner, 'success', false],
        [150, 'scope.cancelled'],
        [150, 'policy.exited'],
        [150, 'operation.settled'],
        [400, 'attempt.settled', loser, loserFails ? 'failure' : 'success', true],
        [400, 'operation.quiescent'],
      ])
      expect(time.pendingTimerCount).toBe(0)
    }
  })

  it('keeps one winner and reports both results when attempts finish together', async () => {
    for (const order of [
      [1, 2],
      [2, 1],
    ] as const) {
      const time = createVirtualClock()
      const recorder = createRecordingObserver()
      const { submissions, work } = controlledWork()
      const handle = compose(hedging(ms(100))).start(work, {
        runtime: { time },
        semantics: readOnly,
        observers: [recorder],
      })
      await time.advanceByAsync(ms(100))
      for (const number of order) submissions[number - 1]?.resolve(`attempt ${number}`)
      const outcome = await handle.outcome
      expect(outcome.kind === 'success' && outcome.value).toBe(`attempt ${order[0]}`)
      await handle.quiescence
      expect(
        recorder.events.flatMap((event) =>
          event.type === 'attempt.settled' ? [[event.attemptNumber, event.outcome]] : [],
        ),
      ).toEqual(order.map((number) => [number, 'success']))
      expect(recorder.events.filter(({ type }) => type === 'operation.settled').length).toBe(1)
      expect(recorder.events.at(-1)?.type).toBe('operation.quiescent')
    }
  })

  it('cancels the loser when the hedge returns, even if the operation continues', async () => {
    const time = createVirtualClock()
    const recorder = createRecordingObserver()
    const { submissions, work } = controlledWork()
    const lingering = definePolicy({
      name: 'lingering',
      async wrap({ runtime }, next) {
        const outcome = await next()
        await runtime.time.sleep(ms(100))
        return outcome
      },
    })
    const handle = compose(lingering, hedging(ms(100))).start(work, {
      runtime: { time },
      semantics: readOnly,
      observers: [recorder],
    })
    await time.advanceByAsync(ms(100))
    submissions[1]?.resolve('hedge')
    await time.advanceByAsync(ms(50))
    const reason: unknown = submissions[0]?.context.signal.reason
    expect(CancellationError.is(reason)).toBe(true)
    submissions[0]?.resolve('initial')
    await time.advanceByAsync(ms(50))
    const outcome = await handle.outcome
    expect(outcome.kind === 'success' && outcome.value).toBe('hedge')
    await handle.quiescence
    // The operation was still active when the loser finished, so it was not late.
    expect(trace(recorder.events).slice(5)).toEqual([
      [100, 'attempt.settled', 2, 'success', false],
      [100, 'scope.cancelled'],
      [100, 'policy.exited'],
      [150, 'attempt.settled', 1, 'success', false],
      [200, 'policy.exited'],
      [200, 'operation.settled'],
      [200, 'operation.quiescent'],
    ])
  })
})

describe('starting concurrent attempts', () => {
  it('gives a hedge refused by an inner policy no attempt identity or number', async () => {
    const time = createVirtualClock()
    const recorder = createRecordingObserver()
    const { submissions, work } = controlledWork()
    const invocations: symbol[] = []
    const outcomes: ClassifiedOutcome<unknown>[] = []
    const limiter = definePolicy({
      name: 'limiter',
      async wrap({ policy }, next) {
        invocations.push(policy.id)
        return invocations.length === 2 ? rejected(new RejectionError('limited')) : next()
      },
    })
    const fanOut = definePolicy({
      name: 'fan out',
      async wrap(_context, next) {
        const initial = next()
        outcomes.push(await next({ attemptType: 'hedge' }))
        void next({ attemptType: 'hedge' })
        return initial
      },
    })
    const handle = compose(fanOut, limiter).start(work, {
      runtime: { time },
      semantics: readOnly,
      observers: [recorder],
    })
    await time.advanceByAsync(ms(1))
    const [refused] = outcomes
    expect(refused?.kind).toBe('rejected')
    expect(refused?.policy).toEqual({
      id: invocations[1],
      name: 'limiter',
      instance: undefined,
    })
    expect(new Set(invocations).size).toBe(3)
    for (const submission of submissions) submission.resolve('done')
    await handle.quiescence
    expect(trace(recorder.events).filter(([, type]) => type === 'attempt.started')).toEqual([
      [0, 'attempt.started', 1, 'initial'],
      [0, 'attempt.started', 2, 'hedge'],
    ])
  })

  it('numbers attempts by when they start, not when they are requested or finish', async () => {
    const time = createVirtualClock()
    const recorder = createRecordingObserver()
    const { submissions, work } = controlledWork()
    const types = ['initial', 'retry', 'hedge', 'probe']
    const fanOut = definePolicy({
      name: 'fan out',
      async wrap(_context, next) {
        const calls = types.map((attemptType) => next({ attemptType }))
        await Promise.all(calls)
        return calls[0] ?? next()
      },
    })
    let entered = 0
    // The first call to enter is the last to start its work.
    const delaying = definePolicy({
      name: 'delaying',
      async wrap({ runtime }, next) {
        await runtime.time.sleep(ms(types.length - entered++))
        return next()
      },
    })
    const handle = compose(fanOut, delaying).start(work, {
      runtime: { time },
      semantics: readOnly,
      observers: [recorder],
    })
    await time.advanceByAsync(ms(4))
    for (const index of [2, 0, 3, 1]) submissions[index]?.resolve('done')
    await handle.quiescence
    expect(
      trace(recorder.events).filter(([, type]) => String(type).startsWith('attempt.')),
    ).toEqual([
      [1, 'attempt.started', 1, 'probe'],
      [2, 'attempt.started', 2, 'hedge'],
      [3, 'attempt.started', 3, 'retry'],
      [4, 'attempt.started', 4, 'initial'],
      [4, 'attempt.settled', 3, 'success', false],
      [4, 'attempt.settled', 1, 'success', false],
      [4, 'attempt.settled', 4, 'success', false],
      [4, 'attempt.settled', 2, 'success', false],
    ])
  })

  it('hedges only if overlap is safe while a timed-out or cancelled attempt is outstanding', async () => {
    for (const stop of ['deadline', 'signal'] as const) {
      for (const concurrencySafe of [false, true]) {
        const time = createVirtualClock()
        const recorder = createRecordingObserver()
        const { submissions, work } = controlledWork()
        const kinds: string[] = []
        const hasty = definePolicy({
          name: 'hasty',
          async wrap(_context, next) {
            const controller = new AbortController()
            const initial = next(
              stop === 'deadline'
                ? { deadline: Deadline.after(ms(10), time) }
                : { signal: controller.signal },
            )
            await time.sleep(ms(10))
            controller.abort()
            kinds.push((await initial).kind)
            return next({ attemptType: 'hedge' })
          },
        })
        const handle = compose(hasty).start(work, {
          runtime: { time },
          semantics: { kind: 'idempotent', concurrencySafe },
          observers: [recorder],
        })
        await time.advanceByAsync(ms(10))
        expect(kinds).toEqual([stop === 'deadline' ? 'timeout' : 'cancelled'])
        expect(submissions.length).toBe(concurrencySafe ? 2 : 1)
        submissions[1]?.resolve('hedged')
        const outcome = await handle.outcome
        if (concurrencySafe) {
          expect(outcome.kind === 'success' && outcome.value).toBe('hedged')
        } else {
          const error = outcome.kind === 'rejected' && outcome.error
          expect(UnsafeRepetitionError.is(error) && error.reason).toBe('unsafe-overlap')
          expect(
            recorder.events.flatMap((event) =>
              event.type === 'repetition.denied' ? [[event.reason, event.attemptType]] : [],
            ),
          ).toEqual([['unsafe-overlap', 'hedge']])
        }
        expect(handle.outstandingWork).toBe(1)
        submissions[0]?.resolve('late')
        await handle.quiescence
      }
    }
  })
})

describe('cancelling one call', () => {
  it('stops waiting for that branch without disturbing its sibling', async () => {
    const time = createVirtualClock()
    const { submissions, work } = controlledWork()
    const branch = new AttributeKey<string>('branch')
    const controller = new AbortController()
    let cancelled: ClassifiedOutcome<unknown> | undefined
    const branching = definePolicy({
      name: 'branching',
      async wrap(context, next) {
        const left = next({
          signal: controller.signal,
          attributes: context.attributes.with(branch, 'left'),
        })
        const right = next({
          attemptType: 'hedge',
          attributes: context.attributes.with(branch, 'right'),
        })
        cancelled = await left
        return right
      },
    })
    const handle = compose(branching).start(work, {
      runtime: { time },
      semantics: readOnly,
    })
    await time.advanceByAsync(ms(1))
    const [left, right] = submissions
    const released: string[] = []
    left?.context.defer(() => void released.push('left'))
    right?.context.defer(() => void released.push('right'))
    const reason = { stop: 'left' }
    controller.abort(reason)
    await time.advanceByAsync(ms(1))

    expect(cancelled?.kind).toBe('cancelled')
    expect(cancelled?.kind === 'cancelled' && cancelled.error).toBe(reason)
    expect(submissions.map(({ context }) => context.attributes.get(branch))).toEqual([
      'left',
      'right',
    ])
    expect(left?.context.signal.reason).toBe(reason)
    expect(right?.context.signal.aborted).toBe(false)
    expect(handle.outstandingWork).toBe(2)

    right?.resolve('right')
    const outcome = await handle.outcome
    expect(outcome.kind === 'success' && outcome.value).toBe('right')
    await time.advanceByAsync(ms(1))
    // Only the sibling has finished, so the cancelled branch keeps its resources.
    expect(released).toEqual(['right'])
    expect(handle.outstandingWork).toBe(1)
    left?.resolve('left')
    await handle.quiescence
    expect(released).toEqual(['right', 'left'])
    expect(await handle.outcome).toBe(outcome)
  })

  it('releases the limits of a call once it finishes, while its policy continues', async () => {
    const time = createVirtualClock()
    let pendingTimers: number | undefined
    const limiting = definePolicy({
      name: 'limiting',
      async wrap(_context, next) {
        const outcome = await next({ deadline: Deadline.after(ms(100), time) })
        pendingTimers = time.pendingTimerCount
        return outcome
      },
    })
    expect(await compose(limiting).execute(() => 'done', { runtime: { time } })).toBe('done')
    expect(pendingTimers).toBe(0)
  })

  it('starts nothing when its signal is already aborted', async () => {
    const reason = { stop: true }
    const { submissions, work } = controlledWork()
    const recorder = createRecordingObserver()
    const cancelling = definePolicy({
      name: 'cancelling',
      wrap: (_context, next) => next({ signal: AbortSignal.abort(reason) }),
    })
    const outcome = await compose(cancelling).executeOutcome(work, { observers: [recorder] })
    expect(outcome.kind).toBe('cancelled')
    expect(outcome.kind === 'cancelled' && outcome.error).toBe(reason)
    expect(submissions.length).toBe(0)
    expect(recorder.events.some(({ type }) => type === 'attempt.started')).toBe(false)
  })

  it('leaves the actual result available to a later wait', async () => {
    const time = createVirtualClock()
    const { submissions, work } = controlledWork()
    const controller = new AbortController()
    const patient = definePolicy({
      name: 'patient',
      async wrap(_context, next) {
        const outcome = await next({ signal: controller.signal })
        return (await next.waitForOutstanding()) ?? outcome
      },
    })
    const result = compose(patient).execute(work, { runtime: { time } })
    controller.abort()
    await time.advanceByAsync(ms(1))
    submissions[0]?.resolve('late')
    expect(await result).toBe('late')
  })
  it('ends a wait for a reservation that is withdrawn before its work runs', async () => {
    const time = createVirtualClock()
    const { submissions, work } = controlledWork()
    const controller = new AbortController()
    const seen: unknown[] = []
    let callFromObserver = () => {}
    const withdrawing = definePolicy({
      name: 'withdrawing',
      async wrap(context, next) {
        // Work waits for a running observer to return, so its call holds only a reservation.
        let wait: ReturnType<typeof next.waitForOutstanding> | undefined
        callFromObserver = () => {
          void next({ signal: controller.signal })
          seen.push(next.checkRepetition())
          controller.abort()
          wait = next.waitForOutstanding()
        }
        context.emitEvent('policy.custom.test.reserving', () => null)
        seen.push(await wait, next.checkRepetition())
        return next()
      },
    })
    const handle = compose(withdrawing).start(work, {
      runtime: { time },
      observers: [{ types: ['policy.custom.test.reserving'], onEvent: () => callFromObserver() }],
    })
    expect(handle.outstandingWork).toBe(0)
    await time.advanceByAsync(ms(1))
    expect(seen).toEqual([
      { eligible: false, reason: 'unsafe-overlap' },
      undefined,
      { eligible: true },
    ])
    expect(submissions.length).toBe(1)
    submissions[0]?.resolve('second')
    const outcome = await handle.outcome
    expect(outcome.kind === 'success' && outcome.value).toBe('second')
  })
  it('waits only for abandoned attempts, not one that another call still awaits', async () => {
    const time = createVirtualClock()
    const { submissions, work } = controlledWork()
    const controller = new AbortController()
    const lost = new Error('lost')
    const waits: (ClassifiedOutcome<unknown> | undefined)[] = []
    const replacing = definePolicy({
      name: 'replacing',
      async wrap(_context, next) {
        const abandoned = next({ signal: controller.signal })
        const hedge = next({ attemptType: 'hedge' })
        await abandoned
        waits.push(await next.waitForOutstanding(), await next.waitForOutstanding())
        return hedge
      },
    })
    const handle = compose(replacing).start(work, { runtime: { time }, semantics: readOnly })
    controller.abort()
    await time.advanceByAsync(ms(1))
    submissions[0]?.reject(lost)
    await time.advanceByAsync(ms(1))
    // The hedge is still running, but its own call will report it.
    expect(handle.outstandingWork).toBe(1)
    expect(waits.length).toBe(2)
    const [late, again] = waits
    expect(late?.kind === 'failure' && late.error).toBe(lost)
    expect(again).toBe(undefined)
    submissions[1]?.resolve('hedge')
    const outcome = await handle.outcome
    expect(outcome.kind === 'success' && outcome.value).toBe('hedge')
    await handle.quiescence
  })
  it('pairs every start with one settlement when an observer cancels a hedge', async () => {
    const recorder = createRecordingObserver()
    const controller = new AbortController()
    const { submissions, work } = controlledWork()
    const replacing = definePolicy({
      name: 'replacing',
      async wrap(_context, next) {
        const initial = next()
        await next({ attemptType: 'hedge', signal: controller.signal })
        void next({ attemptType: 'hedge' })
        for (const submission of submissions) submission.resolve('done')
        return initial
      },
    })
    const handle = compose(replacing).start(work, {
      semantics: readOnly,
      classifiers: [
        // The kernel knows the work never ran, so this rule must not apply to it.
        (outcome) => (outcome.kind === 'cancelled' ? { completionCertainty: 'unknown' } : {}),
      ],
      observers: [
        recorder,
        {
          onEvent(event) {
            if (event.type === 'attempt.started' && event.attemptNumber === 2) controller.abort()
          },
        },
      ],
    })
    await handle.quiescence
    const attempts = recorder.events.flatMap((event) => {
      if (event.type === 'attempt.started') return [[event.attemptNumber, 'started']]
      if (event.type !== 'attempt.settled') return []
      return [[event.attemptNumber, event.outcome, event.classification.completionCertainty]]
    })
    expect(attempts).toEqual([
      [1, 'started'],
      [2, 'started'],
      [2, 'cancelled', 'not-completed'],
      [3, 'started'],
      [1, 'success', 'completed'],
      [3, 'success', 'completed'],
    ])
  })
})
