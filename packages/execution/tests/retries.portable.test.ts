import { describe, expect, it } from '@fixture/test-runner'
import { Deadline, Duration } from '@resiliencejs/time'
import { createVirtualClock } from '@resiliencejs/time/testing'
import {
  AttributeKey,
  compose,
  definePolicy,
  defineTransform,
  success,
  UnsafeRepetitionError,
  type Continuation,
  type AttemptContext,
  type AttemptType,
  type ClassifiedOutcome,
  type OperationSemantics,
} from '../src/index.js'
import { createRecordingObserver } from '../src/testing.js'

const keyed: OperationSemantics = { kind: 'keyed-idempotent', key: 'payment-1' }

describe('sequential repetition', () => {
  it('gives each attempt its own identity, intent and scope under one operation', async () => {
    const label = new AttributeKey<string>('label')
    const retry = definePolicy({
      name: 'retry',
      async wrap(context, next) {
        const first = await next({ attributes: context.attributes.with(label, 'first') })
        return first.kind === 'failure' ? next({ attemptType: 'retry' }) : first
      },
    })
    // The intent must survive a policy that says nothing about it.
    const passThrough = definePolicy({ name: 'pass through', wrap: (_context, next) => next() })
    const contexts: AttemptContext[] = []
    const recorder = createRecordingObserver()
    const outcome = await compose(retry, passThrough).executeOutcome(
      (context) => {
        contexts.push(context)
        if (contexts.length === 1) throw new Error('offline')
        return 'paid'
      },
      { semantics: keyed, observers: [recorder] },
    )
    expect(outcome.kind === 'success' && outcome.value).toBe('paid')
    expect(outcome.policy).toBe(undefined)
    expect(contexts.map(({ attempt }) => [attempt.number, attempt.type])).toEqual([
      [1, 'initial'],
      [2, 'retry'],
    ])
    const [first, second] = contexts as [AttemptContext, AttemptContext]
    expect(first.attempt.id === second.attempt.id).toBe(false)
    expect(first.signal === second.signal).toBe(false)
    expect(first.signal.aborted).toBe(true)
    expect(second.operation).toBe(first.operation)
    expect(second.operation.semantics).toEqual(keyed)
    expect(contexts.map(({ attributes }) => attributes.get(label))).toEqual(['first', undefined])
    expect(
      recorder.events.flatMap((event) =>
        'attemptNumber' in event ? [[event.type, event.attemptNumber, event.attemptType]] : [],
      ),
    ).toEqual([
      ['attempt.started', 1, 'initial'],
      ['attempt.settled', 1, 'initial'],
      ['attempt.started', 2, 'retry'],
      ['attempt.settled', 2, 'retry'],
    ])
  })
})

/** An inner layer between a repeating policy and the work. */
const inner = definePolicy({ name: 'inner', wrap: (_context, next) => next() })

/** Calls the continuation again whatever the first outcome was. */
function repeating(attemptType: AttemptType) {
  return definePolicy({
    name: 'repeating',
    async wrap(_context, next) {
      await next()
      return next({ attemptType })
    },
  })
}

function denialOf(outcome: ClassifiedOutcome<unknown>): UnsafeRepetitionError {
  if (outcome.kind === 'rejected' && UnsafeRepetitionError.is(outcome.error)) return outcome.error
  throw new Error(`Expected an unsafe repetition, not ${outcome.kind}`)
}

describe('denied repetition', () => {
  it('explains the denial with the prior outcome and starts no attempt', async () => {
    const error = new Error('connection lost')
    const cases = [
      { reason: 'prior-completion', kind: 'success', work: () => 'paid' },
      {
        reason: 'unknown-completion',
        kind: 'failure',
        work: () => {
          throw error
        },
      },
    ] as const
    for (const { reason, kind, work } of cases) {
      const recorder = createRecordingObserver()
      let calls = 0
      let ids = 0
      const outcome = await compose(repeating('custom')).executeOutcome(
        () => {
          calls++
          return work()
        },
        { observers: [recorder], runtime: { generateId: () => Symbol(++ids) } },
      )
      const denial = denialOf(outcome)
      expect(denial.reason).toBe(reason)
      expect(denial.priorOutcome?.kind).toBe(kind)
      if (denial.priorOutcome?.kind === 'success') expect(denial.priorOutcome.value).toBe('paid')
      if (denial.priorOutcome?.kind === 'failure') expect(denial.priorOutcome.error).toBe(error)
      expect(calls).toBe(1)
      // One operation, one policy invocation and one attempt.
      expect(ids).toBe(3)
      expect(recorder.events.map((event) => event.type)).toEqual([
        'operation.started',
        'policy.entered',
        'attempt.started',
        'attempt.settled',
        'repetition.denied',
        'policy.exited',
        'operation.settled',
        'operation.quiescent',
      ])
      expect(recorder.events[4]).toMatchObject({
        operationId: recorder.events[0]?.operationId,
        sequence: 5,
        reason,
        attemptType: 'custom',
      })
      const values: unknown[] = Object.values(recorder.events[4] ?? {})
      expect(values.includes('paid') || values.includes(error)).toBe(false)
    }
  })

  it('lets exactly one of several racing calls reach unsafe work', async () => {
    for (const semantics of [undefined, keyed]) {
      let calls = 0
      const outcomes: ClassifiedOutcome<unknown>[] = []
      const racing = definePolicy({
        name: 'racing',
        async wrap(_context, next) {
          const [first, ...rest] = await Promise.all([
            next(),
            next({ attemptType: 'hedge' }),
            next({ attemptType: 'retry' }),
          ])
          outcomes.push(...rest)
          return first
        },
      })
      const result = await compose(racing, inner).execute(
        async () => {
          calls++
          await Promise.resolve()
          return 'paid'
        },
        { semantics },
      )
      expect(result).toBe('paid')
      expect(calls).toBe(1)
      expect(outcomes.map((outcome) => denialOf(outcome).reason)).toEqual([
        'unsafe-overlap',
        'unsafe-overlap',
      ])
      expect(outcomes.map((outcome) => denialOf(outcome).priorOutcome)).toEqual([
        undefined,
        undefined,
      ])
    }
  })

  it('reserves the attempt before an observer of its start can request another', async () => {
    let calls = 0
    let reentrant: Promise<ClassifiedOutcome<unknown>> | undefined
    let request: (() => Promise<ClassifiedOutcome<unknown>>) | undefined
    const exposing = definePolicy({
      name: 'exposing',
      wrap(_context, next) {
        request = next
        return next()
      },
    })
    await compose(exposing).execute(() => ++calls, {
      observers: [
        {
          onEvent(event) {
            if (event.type === 'attempt.started') reentrant ??= request?.()
          },
        },
      ],
    })
    expect(calls).toBe(1)
    const denied = await reentrant
    expect(denied && denialOf(denied).reason).toBe('unsafe-overlap')
  })

  it('repeats non-idempotent work once a classifier establishes that it had no effect', async () => {
    let calls = 0
    const outcome = await compose(repeating('retry')).executeOutcome(
      () => {
        if (++calls === 1) throw new Error('refused')
        return 'paid'
      },
      {
        classifiers: [
          ({ kind }) => (kind === 'failure' ? { completionCertainty: 'not-completed' } : {}),
        ],
      },
    )
    expect(outcome.kind === 'success' && outcome.value).toBe('paid')
    expect(calls).toBe(2)
  })
})

const second = Duration.seconds(1)

describe('narrowed deadlines', () => {
  it('times out one call without ending the operation or widening its deadline', async () => {
    const time = createVirtualClock()
    const deadline = Deadline.after(Duration.seconds(10), time)
    const contexts: AttemptContext[] = []
    const views: ClassifiedOutcome<unknown>[] = []
    const perAttempt = definePolicy({
      name: 'per attempt',
      async wrap(context, next) {
        views.push(await next({ deadline: Deadline.after(second, time) }))
        expect(context.signal.aborted).toBe(false)
        expect(context.deadline).toBe(deadline)
        return next({
          attemptType: 'retry',
          deadline: Deadline.after(Duration.seconds(60), time),
        })
      },
    })
    const result = compose(perAttempt, inner).executeOutcome(
      async (context) => {
        contexts.push(context)
        if (contexts.length === 1) await time.sleep(Duration.seconds(5))
        return contexts.length
      },
      { runtime: { time }, deadline, semantics: { kind: 'read-only' } },
    )
    await time.advanceByAsync(second)
    const outcome = await result
    expect(views.map(({ kind }) => kind)).toEqual(['timeout'])
    expect(views[0]?.classification.completionCertainty).toBe('unknown')
    expect(outcome.kind === 'success' && outcome.value).toBe(2)
    const [first, retried] = contexts as [AttemptContext, AttemptContext]
    expect(first.signal.aborted).toBe(true)
    expect(first.deadline === deadline).toBe(false)
    expect(retried.deadline).toBe(deadline)
    await time.advanceByAsync(Duration.seconds(5))
    expect(time.pendingTimerCount).toBe(0)
  })

  it('starts nothing downstream when the narrowed deadline has already expired', async () => {
    const time = createVirtualClock()
    const recorder = createRecordingObserver()
    const impatient = definePolicy({
      name: 'impatient',
      wrap: (_context, next) => next({ deadline: Deadline.after(Duration.zero, time) }),
    })
    const outcome = await compose(impatient, inner).executeOutcome(() => 'paid', {
      runtime: { time },
      observers: [recorder],
    })
    expect(outcome.kind).toBe('timeout')
    expect(outcome.classification.completionCertainty).toBe('not-completed')
    expect(recorder.events.some((event) => event.type === 'attempt.started')).toBe(false)
  })

  it('enforces a narrowed deadline on completion even before timer delivery', async () => {
    const clock = createVirtualClock()
    const timers = createVirtualClock()
    const time = {
      monotonicNow: () => clock.monotonicNow(),
      wallNow: () => clock.wallNow(),
      schedule: timers.schedule.bind(timers),
      sleep: timers.sleep.bind(timers),
    }
    const narrowing = definePolicy({
      name: 'narrowing',
      wrap: (_context, next) => next({ deadline: Deadline.after(second, time) }),
    })
    const slow = definePolicy({
      name: 'slow',
      async wrap(_context, next) {
        const outcome = await next()
        clock.advanceBy(second)
        return outcome
      },
    })
    const outcome = await compose(narrowing, slow).executeOutcome(() => 'paid', {
      runtime: { time },
    })
    expect(outcome.kind).toBe('timeout')
    expect(timers.pendingTimerCount).toBe(0)
  })

  it('settles an announced attempt that expiry kept from running, then starts the next', async () => {
    const time = createVirtualClock()
    const recorder = createRecordingObserver()
    const repeatingAfterTimeout = definePolicy({
      name: 'repeating after timeout',
      async wrap(_context, next) {
        const outcome = await next({ deadline: Deadline.after(second, time) })
        return outcome.kind === 'timeout' ? next() : outcome
      },
    })
    let delayed = false
    const attempt = await compose(repeatingAfterTimeout).execute((context) => context.attempt, {
      runtime: { time },
      observers: [
        recorder,
        {
          onEvent(event) {
            if (event.type !== 'attempt.started' || delayed) return
            delayed = true
            time.advanceBy(second)
          },
        },
      ],
    })
    // Undeclared semantics allow the second attempt because the first never ran.
    expect([attempt.number, attempt.type]).toEqual([2, 'retry'])
    expect(
      recorder.events.flatMap((event): unknown[][] => {
        if (event.type === 'attempt.started') return [[event.type, event.attemptNumber]]
        if (event.type !== 'attempt.settled') return []
        return [[event.type, event.attemptNumber, event.outcome, event.classification]]
      }),
    ).toEqual([
      ['attempt.started', 1],
      [
        'attempt.settled',
        1,
        'timeout',
        {
          retryability: 'unknown',
          healthImpact: 'neutral',
          failureCategory: 'timeout',
          completionCertainty: 'not-completed',
        },
      ],
      ['attempt.started', 2],
      [
        'attempt.settled',
        2,
        'success',
        {
          retryability: 'non-retryable',
          healthImpact: 'healthy',
          completionCertainty: 'completed',
        },
      ],
    ])
  })

  it('refuses an override from another timeline as a policy defect', async () => {
    const foreign = definePolicy({
      name: 'foreign',
      wrap: (_context, next) => next({ deadline: Deadline.after(second, createVirtualClock()) }),
    })
    const outcome = await compose(foreign).executeOutcome(() => 'paid', {
      runtime: { time: createVirtualClock() },
    })
    expect(outcome.kind === 'failure' && outcome.error).toBeInstanceOf(RangeError)
    expect(outcome.policy?.name).toBe('foreign')
  })
})

/** Work whose completion a test controls, counting how often it is submitted. */
function payment() {
  const submissions: ((settle: { value: string } | { error: unknown }) => void)[] = []
  return {
    submissions,
    work: () =>
      new Promise<string>((resolve, reject) => {
        submissions.push((settle) => {
          if ('value' in settle) resolve(settle.value)
          else reject(settle.error)
        })
      }),
  }
}

describe('eligibility checks', () => {
  it('lets a policy preserve the original outcome instead of a denial', async () => {
    const error = new Error('connection lost')
    const reasons: unknown[] = []
    const careful = definePolicy({
      name: 'careful',
      async wrap(_context, next) {
        expect(next.checkRepetition()).toEqual({ eligible: true })
        const outcome = await next()
        const eligibility = next.checkRepetition()
        reasons.push(eligibility.eligible || eligibility.reason)
        return eligibility.eligible ? next({ attemptType: 'retry' }) : outcome
      },
    })
    const recorder = createRecordingObserver()
    const outcome = await compose(careful).executeOutcome(() => Promise.reject(error), {
      observers: [recorder],
    })
    expect(outcome.kind === 'failure' && outcome.error).toBe(error)
    expect(outcome.policy).toBe(undefined)
    expect(reasons).toEqual(['unknown-completion'])
    expect(recorder.events.some((event) => event.type === 'repetition.denied')).toBe(false)
  })

  it('repeats automatically only when retryable, or when unknown failures are opted into', async () => {
    const cases = [
      { retryability: 'retryable', retryUnknown: undefined, calls: 2 },
      { retryability: undefined, retryUnknown: undefined, calls: 1 },
      { retryability: 'unknown', retryUnknown: false, calls: 1 },
      { retryability: undefined, retryUnknown: true, calls: 2 },
      { retryability: 'non-retryable', retryUnknown: true, calls: 1 },
    ] as const
    for (const { retryability, retryUnknown, calls: expected } of cases) {
      for (const semantics of [keyed, undefined]) {
        let calls = 0
        const retry = definePolicy({
          name: 'retry',
          async wrap(_context, next) {
            const outcome = await next()
            return next.shouldRepeat(outcome, { retryUnknown })
              ? next({ attemptType: 'retry' })
              : outcome
          },
        })
        const outcome = await compose(retry).executeOutcome(
          () => {
            calls++
            throw new Error('offline')
          },
          { semantics, classifiers: [() => (retryability ? { retryability } : {})] },
        )
        expect(outcome.kind).toBe('failure')
        // Neither retryability nor opting in overrides undeclared semantics.
        expect(calls).toBe(semantics ? expected : 1)
      }
    }
  })

  it('never recommends repetition after cancellation, expiry or the end of the policy', async () => {
    const time = createVirtualClock()
    const observed: boolean[] = []
    let saved: Continuation<unknown> | undefined
    let failure: ClassifiedOutcome<unknown> | undefined
    const options = { retryUnknown: true }
    const ending = (end: () => void) =>
      definePolicy({
        name: 'ending',
        async wrap(_context, next) {
          const outcome = await next()
          observed.push(next.shouldRepeat(outcome, options))
          end()
          observed.push(next.shouldRepeat(outcome, options))
          saved = next
          failure = outcome
          return next()
        },
      })
    const controller = new AbortController()
    const endings = [
      { end: () => time.advanceBy(second), kind: 'timeout' },
      { end: () => controller.abort('stop'), kind: 'cancelled' },
    ]
    for (const { end, kind } of endings) {
      let calls = 0
      const outcome = await compose(ending(end)).executeOutcome(
        () => {
          calls++
          throw new Error('offline')
        },
        {
          semantics: keyed,
          runtime: { time },
          signal: controller.signal,
          deadline: Deadline.after(second, time),
        },
      )
      expect(outcome.kind).toBe(kind)
      expect(calls).toBe(1)
    }
    expect(observed).toEqual([true, false, true, false])

    const returning = definePolicy({
      name: 'returning',
      async wrap(_context, next) {
        saved = next
        failure = await next()
        return failure as never
      },
    })
    await compose(returning).executeOutcome(() => Promise.reject(new Error('offline')), {
      semantics: keyed,
    })
    expect(failure && saved?.shouldRepeat(failure, options)).toBe(false)
  })
})

describe('waiting for outstanding attempts', () => {
  /** Bounds each attempt, then waits for a timed-out one before submitting again. */
  const patient = (time: ReturnType<typeof createVirtualClock>, patience: Duration) =>
    definePolicy({
      name: 'patient',
      async wrap(_context, next) {
        const outcome = await next({ deadline: Deadline.after(second, time) })
        if (outcome.kind !== 'timeout') return outcome
        const late = await next.waitForOutstanding({ deadline: Deadline.after(patience, time) })
        if (late?.kind === 'success') return late
        return next.shouldRepeat(outcome, { retryUnknown: true })
          ? next({ attemptType: 'retry' })
          : outcome
      },
    })

  it('accepts a delayed payment success without resubmitting it', async () => {
    const time = createVirtualClock()
    const { submissions, work } = payment()
    const recorder = createRecordingObserver()
    const handle = compose(patient(time, Duration.seconds(5)), inner).start(work, {
      runtime: { time },
      observers: [recorder],
    })
    await time.advanceByAsync(second)
    expect(handle.outstandingWork).toBe(1)
    submissions[0]?.({ value: 'paid' })
    const outcome = await handle.outcome
    expect(outcome.kind === 'success' && outcome.value).toBe('paid')
    expect(outcome.classification.completionCertainty).toBe('completed')
    // The work supplied this value, so the policy is not its source.
    expect(outcome.policy).toBe(undefined)
    expect(submissions.length).toBe(1)
    await handle.quiescence
    expect(time.pendingTimerCount).toBe(0)
    expect(
      recorder.events.map((event) =>
        event.type === 'attempt.settled' ? [event.type, event.outcome, event.late] : event.type,
      ),
    ).toEqual([
      'operation.started',
      'policy.entered',
      'policy.entered',
      'attempt.started',
      'scope.cancelled',
      'scope.cancelled',
      ['attempt.settled', 'success', false],
      'policy.exited',
      'policy.exited',
      'operation.settled',
      'operation.quiescent',
    ])
  })

  it('resubmits a keyed payment only after the timed-out attempt fails', async () => {
    const time = createVirtualClock()
    const { submissions, work } = payment()
    const handle = compose(patient(time, Duration.seconds(5))).start(work, {
      runtime: { time },
      semantics: keyed,
    })
    await time.advanceByAsync(second)
    await time.advanceByAsync(Duration.zero)
    expect(submissions.length).toBe(1)
    submissions[0]?.({ error: new Error('declined by gateway') })
    await time.advanceByAsync(Duration.zero)
    expect(submissions.length).toBe(2)
    submissions[1]?.({ value: 'paid' })
    const outcome = await handle.outcome
    expect(outcome.kind === 'success' && outcome.value).toBe('paid')
  })

  it('keeps the original timeout when the wait expires first', async () => {
    const time = createVirtualClock()
    const { submissions, work } = payment()
    const handle = compose(patient(time, second)).start(work, {
      runtime: { time },
      semantics: keyed,
    })
    await time.advanceByAsync(Duration.seconds(2))
    expect((await handle.outcome).kind).toBe('timeout')
    submissions[0]?.({ value: 'paid' })
    await handle.quiescence
    // A result that arrives after settlement is only observed.
    expect((await handle.outcome).kind).toBe('timeout')
    expect(submissions.length).toBe(1)
    expect(time.pendingTimerCount).toBe(0)
  })

  it('stops waiting when the operation or the wait itself is cancelled', async () => {
    for (const target of ['operation', 'wait'] as const) {
      const time = createVirtualClock()
      const { submissions, work } = payment()
      const controller = new AbortController()
      const waits: (ClassifiedOutcome<unknown> | undefined)[] = []
      const waiting = definePolicy({
        name: 'waiting',
        async wrap(_context, next) {
          const outcome = await next({ deadline: Deadline.after(second, time) })
          waits.push(await next.waitForOutstanding({ signal: controller.signal }))
          return outcome
        },
      })
      const handle = compose(waiting).start(work, { runtime: { time } })
      await time.advanceByAsync(second)
      await time.advanceByAsync(Duration.zero)
      const reason = { stop: target }
      if (target === 'operation') handle.cancel(reason)
      else controller.abort(reason)
      const outcome = await handle.outcome
      expect(outcome.kind).toBe(target === 'operation' ? 'cancelled' : 'timeout')
      await time.advanceByAsync(Duration.zero)
      const [wait] = waits
      expect(wait?.kind).toBe('cancelled')
      expect(wait?.kind === 'cancelled' && wait.error).toBe(reason)
      submissions[0]?.({ value: 'paid' })
      await handle.quiescence
      expect(submissions.length).toBe(1)
      expect((await handle.outcome).kind).toBe(outcome.kind)
    }
  })

  it('reports a late result that arrived before the wait, but only once', async () => {
    const time = createVirtualClock()
    const { submissions, work } = payment()
    const seen: unknown[] = []
    const backingOff = definePolicy({
      name: 'backing off',
      async wrap(context, next) {
        expect(await next.waitForOutstanding()).toBe(undefined)
        await next({ deadline: Deadline.after(second, time) })
        await context.runtime.time.sleep(second)
        const late = await next.waitForOutstanding()
        seen.push(late?.kind === 'success' && late.value, await next.waitForOutstanding())
        return late ?? next()
      },
    })
    const result = compose(backingOff).execute(work, { runtime: { time } })
    await time.advanceByAsync(second)
    submissions[0]?.({ value: 'paid' })
    await time.advanceByAsync(Duration.zero)
    await time.advanceByAsync(second)
    expect(await result).toBe('paid')
    expect(seen).toEqual(['paid', undefined])
  })

  it('accepts the first late success while other attempts are outstanding', async () => {
    const time = createVirtualClock()
    const { submissions, work } = payment()
    const overlapping = definePolicy({
      name: 'overlapping',
      async wrap(_context, next) {
        const deadline = Deadline.after(second, time)
        await Promise.all([next({ deadline }), next({ deadline }), next({ deadline })])
        return (await next.waitForOutstanding()) ?? next()
      },
    })
    const handle = compose(overlapping).start(work, {
      runtime: { time },
      semantics: { kind: 'read-only' },
    })
    await time.advanceByAsync(second)
    submissions[2]?.({ error: new Error('offline') })
    await time.advanceByAsync(Duration.zero)
    submissions[1]?.({ value: 'second' })
    const outcome = await handle.outcome
    expect(outcome.kind === 'success' && outcome.value).toBe('second')
    expect(handle.outstandingWork).toBe(1)
    submissions[0]?.({ value: 'first' })
    await handle.quiescence
    expect(submissions.length).toBe(3)
  })

  it('still reports a success that an inner policy delayed past the deadline', async () => {
    for (const slowPolicy of ['forwards', 'waits', 'sets an earlier deadline'] as const) {
      const innerWaits = slowPolicy === 'waits'
      const limit = innerWaits ? Duration.milliseconds(1) : Duration.milliseconds(500)
      const time = createVirtualClock()
      const { submissions, work } = payment()
      const slow = definePolicy({
        name: 'slow',
        async wrap(_context, next) {
          const outcome = await next(
            slowPolicy === 'forwards' ? {} : { deadline: Deadline.after(limit, time) },
          )
          const result = innerWaits ? ((await next.waitForOutstanding()) ?? outcome) : outcome
          await time.sleep(Duration.seconds(2))
          return result
        },
      })
      const result = compose(patient(time, second), slow).executeOutcome(work, {
        runtime: { time },
      })
      await time.advanceByAsync(Duration.milliseconds(1))
      submissions[0]?.({ value: 'paid' })
      await time.advanceByAsync(second)
      const outcome = await result
      expect(outcome.kind === 'success' && outcome.value).toBe('paid')
      expect(submissions.length).toBe(1)
      await time.advanceByAsync(Duration.seconds(2))
    }
  })

  it('reports the last failure to finish when every attempt failed before the wait', async () => {
    const time = createVirtualClock()
    const { submissions, work } = payment()
    let late: ClassifiedOutcome<unknown> | undefined
    const backingOff = definePolicy({
      name: 'backing off',
      async wrap(_context, next) {
        const deadline = Deadline.after(second, time)
        const [outcome] = await Promise.all([next({ deadline }), next({ deadline })])
        await time.sleep(second)
        late = await next.waitForOutstanding()
        return outcome
      },
    })
    const result = compose(backingOff).executeOutcome(work, {
      runtime: { time },
      semantics: { kind: 'read-only' },
    })
    await time.advanceByAsync(second)
    submissions[1]?.({ error: 'finished first' })
    await time.advanceByAsync(Duration.zero)
    submissions[0]?.({ error: 'finished last' })
    await time.advanceByAsync(second)
    await result
    expect(late?.kind === 'failure' && late.error).toBe('finished last')
  })

  it('keeps a raw late success from policies outside a transformation', async () => {
    const time = createVirtualClock()
    for (const position of ['outside', 'inside'] as const) {
      const { submissions, work } = payment()
      const waits: unknown[] = []
      const waiting = definePolicy({
        name: 'waiting',
        async wrap(_context, next) {
          const outcome = await next({ deadline: Deadline.after(second, time) })
          const late = await next.waitForOutstanding()
          const eligibility = next.checkRepetition()
          waits.push(late?.kind, eligibility.eligible || eligibility.reason)
          return late ?? outcome
        },
      })
      const measuring = defineTransform<string, number>({
        name: 'measuring',
        async wrap(_context, next) {
          const outcome = await next()
          return outcome.kind === 'success' ? success(outcome.value.length) : outcome
        },
      })
      const pipeline =
        position === 'outside' ? compose(waiting, measuring) : compose(measuring, waiting)
      const result = pipeline.executeOutcome(work, { runtime: { time } })
      await time.advanceByAsync(second)
      submissions[0]?.({ value: 'paid' })
      const outcome = await result
      if (position === 'outside') {
        // The wait still ends with the attempt, but its string is not the promised number.
        expect(waits).toEqual([undefined, 'prior-completion'])
        expect(outcome.kind).toBe('timeout')
      } else {
        expect(waits).toEqual(['success', 'prior-completion'])
        expect(outcome.kind === 'success' && outcome.value).toBe(4)
      }
      expect(submissions.length).toBe(1)
    }
  })

  it('keeps a raw late success from policies outside one that could have replaced it', async () => {
    const time = createVirtualClock()
    const { submissions, work } = payment()
    const reviewing = definePolicy<null>({
      name: 'reviewing',
      suppliesValue: true,
      async wrap(_context, next) {
        const outcome = await next()
        return outcome.kind === 'success' ? success(null) : outcome
      },
    })
    const late: unknown[] = []
    const waiting = definePolicy({
      name: 'waiting',
      async wrap(_context, next) {
        const outcome = await next({ deadline: Deadline.after(second, time) })
        late.push(await next.waitForOutstanding())
        return outcome
      },
    })
    const result = compose(waiting, reviewing).executeOutcome(work, { runtime: { time } })
    await time.advanceByAsync(second)
    submissions[0]?.({ value: 'paid' })
    expect((await result).kind).toBe('timeout')
    expect(late).toEqual([undefined])
  })

  it('refuses to wait once the policy has returned', async () => {
    let saved: Continuation<unknown> | undefined
    const leaking = definePolicy({
      name: 'leaking',
      wrap(_context, next) {
        saved = next
        return next()
      },
    })
    await compose(leaking).execute(() => 'paid')
    const refused = await saved?.waitForOutstanding()
    expect(refused?.kind === 'rejected' && refused.error.code).toBe('ERR_CONTINUATION_CLOSED')
  })
})
