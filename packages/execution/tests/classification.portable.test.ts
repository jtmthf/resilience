import { describe, expect, it } from '@fixture/test-runner'
import { Deadline, Duration } from '@resiliencejs/time'
import { createVirtualClock } from '@resiliencejs/time/testing'
import {
  classifyOutcome,
  AttributeKey,
  compose,
  definePolicy,
  defineTransform,
  success,
  execute,
  executeOutcome,
  rejected,
  RejectionError,
} from '../src/index.js'
import type { Classification, ExecutionDiagnostic, OutcomeClassifier } from '../src/index.js'
import { createRecordingObserver } from '../src/testing.js'

describe('execution classification', () => {
  it('classifies a successful response with an ordered synchronous classifier', async () => {
    const response = { status: 503 }
    const outcome = await executeOutcome(() => response, {
      classifiers: [
        (candidate) =>
          candidate.kind === 'success' && candidate.value.status === 503
            ? {
                retryability: 'retryable',
                healthImpact: 'unhealthy',
                failureCategory: 'overload',
              }
            : {},
      ],
    })
    expect(outcome).toEqual({
      kind: 'success',
      value: response,
      classification: {
        retryability: 'retryable',
        healthImpact: 'unhealthy',
        failureCategory: 'overload',
        completionCertainty: 'unknown',
      },
    })
    expect(outcome.kind === 'success' && outcome.value).toBe(response)
  })

  it('contains classifier failures and fills unresolved answers conservatively at attempt and operation boundaries', async () => {
    const applicationError = new Error('application failed')
    const classifierError = new Error('classifier failed')
    const diagnostics: ExecutionDiagnostic[] = []
    const outcome = await executeOutcome(
      () => {
        throw applicationError
      },
      {
        classifiers: [
          () => ({ retryability: 'retryable' }),
          () => {
            throw classifierError
          },
          () => ({ healthImpact: 'healthy', completionCertainty: 'completed' }),
        ],
        onDiagnostic(diagnostic) {
          diagnostics.push(diagnostic)
        },
      },
    )
    expect(outcome).toEqual({
      kind: 'failure',
      failureSource: 'application',
      error: applicationError,
      classification: {
        retryability: 'retryable',
        healthImpact: 'unknown',
        failureCategory: 'unknown',
        completionCertainty: 'unknown',
      },
    })
    expect(
      diagnostics.flatMap((diagnostic) =>
        diagnostic.type === 'classifier.failed'
          ? [{ type: diagnostic.type, subject: diagnostic.subject, error: diagnostic.error }]
          : [],
      ),
    ).toEqual([
      { type: 'classifier.failed', subject: 'attempt', error: classifierError },
      { type: 'classifier.failed', subject: 'operation', error: classifierError },
    ])
  })

  it('exposes independent attempt and operation classifications on settlement events', async () => {
    const recorder = createRecordingObserver()
    const response = { status: 503 }
    const outcome = await executeOutcome(() => response, {
      observers: [recorder],
      classifiers: [
        (_outcome, context) => ({
          retryability: 'retryable',
          healthImpact: 'attempt' in context ? 'unhealthy' : 'neutral',
          failureCategory: 'overload',
        }),
      ],
    })
    expect(outcome.classification).toEqual({
      retryability: 'retryable',
      healthImpact: 'neutral',
      failureCategory: 'overload',
      completionCertainty: 'unknown',
    })
    const attemptSettled = recorder.events.find((event) => event.type === 'attempt.settled')
    const operationSettled = recorder.events.find((event) => event.type === 'operation.settled')
    expect(attemptSettled).toMatchObject({
      classification: {
        retryability: 'retryable',
        healthImpact: 'unhealthy',
        failureCategory: 'overload',
        completionCertainty: 'unknown',
      },
    })
    expect(operationSettled).toMatchObject({
      classification: {
        retryability: 'retryable',
        healthImpact: 'neutral',
        failureCategory: 'overload',
        completionCertainty: 'unknown',
      },
    })
  })

  it('composes partial classifiers independently without replacing explicit answers', async () => {
    const refusal = { ok: false as const, reason: 'declined' }
    const outcome = await executeOutcome(() => refusal, {
      classifiers: [
        () => ({
          retryability: 'unknown',
          healthImpact: 'neutral',
          failureCategory: 'card-declined',
        }),
        () => ({
          retryability: 'retryable',
          healthImpact: 'unknown',
          failureCategory: 'overload',
          completionCertainty: 'not-completed',
        }),
        () => ({
          healthImpact: 'healthy',
          completionCertainty: 'completed',
        }),
      ],
    })
    expect(outcome).toEqual({
      kind: 'success',
      value: refusal,
      classification: {
        retryability: 'unknown',
        healthImpact: 'neutral',
        failureCategory: 'card-declined',
        completionCertainty: 'not-completed',
      },
    })
    expect(outcome.kind === 'success' && outcome.value).toBe(refusal)
  })

  it('defaults completion certainty from whether work was invoked', async () => {
    const controller = new AbortController()
    const reason = { stopped: true }
    controller.abort(reason)
    let calls = 0
    const cancelled = await executeOutcome(
      () => {
        calls++
      },
      { signal: controller.signal },
    )
    expect(calls).toBe(0)
    expect(cancelled).toEqual({
      kind: 'cancelled',
      error: reason,
      classification: {
        retryability: 'non-retryable',
        healthImpact: 'neutral',
        failureCategory: 'cancelled',
        completionCertainty: 'not-completed',
      },
    })

    const error = new Error('application failed')
    const failed = await executeOutcome(() => {
      throw error
    })
    expect(failed).toEqual({
      kind: 'failure',
      failureSource: 'application',
      error,
      classification: {
        retryability: 'unknown',
        healthImpact: 'unknown',
        failureCategory: 'unknown',
        completionCertainty: 'unknown',
      },
    })
  })

  it('classifies a pre-invocation rejection as having no effect', async () => {
    const context = await execute((attempt) => attempt)
    const classification = classifyOutcome({
      outcome: rejected(new RejectionError('refused')),
      context,
      invoked: false,
    })
    expect(classification).toEqual({
      retryability: 'non-retryable',
      healthImpact: 'neutral',
      failureCategory: 'rejected',
      completionCertainty: 'not-completed',
    })
  })

  it('never asks classifiers about an interruption that kept the work from running', async () => {
    let asked = 0
    const misleading: OutcomeClassifier = () => {
      asked++
      return {
        retryability: 'retryable',
        healthImpact: 'unhealthy',
        failureCategory: 'custom',
        completionCertainty: 'unknown',
      }
    }
    for (const kind of ['timeout', 'cancelled'] as const) {
      const expected = {
        retryability: kind === 'timeout' ? 'unknown' : 'non-retryable',
        healthImpact: 'neutral',
        failureCategory: kind,
        completionCertainty: 'not-completed',
      }
      for (const when of ['before the operation', 'in a policy', 'as the attempt starts']) {
        const time = createVirtualClock()
        const controller = new AbortController()
        const second = Duration.seconds(1)
        const deadline = Deadline.after(second, time)
        const interrupt = () => {
          if (kind === 'timeout') time.advanceBy(second)
          else controller.abort('stop')
        }
        const seen: Classification[] = []
        const interrupting = definePolicy({
          name: 'interrupting',
          async wrap(_context, next) {
            if (when === 'in a policy') interrupt()
            const outcome = await next()
            seen.push(outcome.classification)
            return outcome
          },
        })
        if (when === 'before the operation') interrupt()
        const handle = compose(interrupting).start(() => expect.unreachable(), {
          runtime: { time },
          signal: controller.signal,
          deadline,
          classifiers: [misleading],
          observers: [
            {
              types: ['attempt.started'],
              onEvent() {
                if (when === 'as the attempt starts') interrupt()
              },
            },
          ],
        })
        const outcome = await handle.outcome
        await handle.quiescence
        expect(outcome.kind).toBe(kind)
        expect(outcome.classification).toEqual(expected)
        expect(seen).toEqual(when === 'before the operation' ? [] : [expected])

        const classification = await execute((context) =>
          classifyOutcome({ outcome, context, classifiers: [misleading], invoked: false }),
        )
        expect(classification).toEqual(expected)
      }
    }
    expect(asked).toBe(0)
  })

  it('classifies a policy refusal without starting an attempt', async () => {
    const error = new RejectionError('refused')
    const policy = definePolicy({
      name: 'refuse',
      wrap: () => Promise.resolve(rejected(error)),
    })
    let calls = 0
    const outcome = await compose(policy).executeOutcome(() => {
      calls++
      return 'paid'
    })
    expect(calls).toBe(0)
    expect(outcome.kind).toBe('rejected')
    expect(outcome.kind === 'rejected' && outcome.error).toBe(error)
    expect(outcome.policy?.name).toBe('refuse')
    expect(outcome.classification).toEqual({
      retryability: 'non-retryable',
      healthImpact: 'neutral',
      failureCategory: 'rejected',
      completionCertainty: 'not-completed',
    })
  })

  it('lets policies inspect classified downstream outcomes', async () => {
    const seen: Classification[] = []
    const policy = definePolicy({
      name: 'inspect',
      async wrap(_context, next) {
        const downstream = await next()
        seen.push(downstream.classification)
        return downstream
      },
    })
    const response = { status: 503 }
    const outcome = await compose(policy).executeOutcome(() => response, {
      classifiers: [
        (candidate) =>
          candidate.kind === 'success' && candidate.value.status === 503
            ? {
                retryability: 'retryable',
                healthImpact: 'unhealthy',
                failureCategory: 'overload',
              }
            : {},
      ],
    })
    const expected = {
      retryability: 'retryable' as const,
      healthImpact: 'unhealthy' as const,
      failureCategory: 'overload' as const,
      completionCertainty: 'unknown' as const,
    }
    expect(seen).toEqual([expected])
    expect(outcome.classification).toEqual(expected)
    expect(outcome.policy).toBeUndefined()
  })
})

it('records a synthetic cache hit without starting work or reporting recovery', async () => {
  const observer = createRecordingObserver()
  const cache = defineTransform<number, number>({
    name: 'cache',
    wrap: () => Promise.resolve(success(7)),
  })
  let calls = 0
  const result = await compose(cache).executeOutcome(() => ++calls, {
    observers: [observer],
    classifiers: [(outcome) => (outcome.policy ? { healthImpact: 'healthy' } : {})],
  })
  expect(calls).toBe(0)
  expect(result.kind === 'success' && result.value).toBe(7)
  expect(result.policy?.name).toBe('cache')
  expect(result.classification.healthImpact).toBe('neutral')
  expect(result.classification.completionCertainty).toBe('not-completed')
  expect(observer.events.map((event) => event.type)).toEqual([
    'operation.started',
    'policy.entered',
    'policy.exited',
    'operation.settled',
    'operation.quiescent',
  ])
  const settled = observer.events.find((event) => event.type === 'operation.settled')
  expect(settled?.policy).toEqual(result.policy)
})

it('shares downstream classification across wrappers and keeps a failed attempt after fallback', async () => {
  const observer = createRecordingObserver()
  const seen: Classification[] = []
  const inspect = definePolicy({
    name: 'inspect',
    async wrap(_context, next) {
      const result = await next()
      seen.push(result.classification)
      return result
    },
  })
  const fallback = defineTransform<number, number | null>({
    name: 'fallback',
    async wrap(_context, next) {
      const result = await next()
      return result.classification.healthImpact === 'unhealthy' ? success(null) : result
    },
  })
  const classified: string[] = []
  const pipeline = compose(inspect, fallback, inspect, inspect)
  const result = await pipeline.executeOutcome(() => Promise.reject(new Error('offline')), {
    observers: [observer],
    classifiers: [
      (outcome, context) => {
        classified.push('attempt' in context ? 'attempt' : (outcome.policy?.name ?? outcome.kind))
        return { healthImpact: outcome.kind === 'failure' ? 'unhealthy' : 'healthy' }
      },
    ],
  })
  expect(result.kind === 'success' && result.value).toBe(null)
  expect(result.policy?.name).toBe('fallback')
  expect(result.classification.completionCertainty).toBe('unknown')
  expect(result.classification.healthImpact).toBe('neutral')
  const attempt = observer.events.find((event) => event.type === 'attempt.settled')
  expect(attempt?.outcome).toBe('failure')
  expect(attempt?.classification.healthImpact).toBe('unhealthy')
  expect(seen.map((answer) => answer.healthImpact)).toEqual(['unhealthy', 'unhealthy', 'neutral'])
  expect(classified).toEqual(['attempt', 'failure', 'fallback'])
})

it('reclassifies a forwarded result when branch attributes change', async () => {
  const local = new AttributeKey<boolean>('local')
  const branch = definePolicy({
    name: 'branch',
    wrap: (context, next) => next(context.withAttribute(local, true)),
  })
  const seen: boolean[] = []
  const result = await compose(branch).executeOutcome(() => 1, {
    classifiers: [
      (_outcome, context) => {
        const isLocal = context.attributes.get(local) ?? false
        seen.push(isLocal)
        return { healthImpact: isLocal ? 'unhealthy' : 'neutral' }
      },
    ],
  })
  expect(seen).toEqual([true, true, false])
  expect(result.classification.healthImpact).toBe('neutral')
})

describe('uncertainty from earlier attempts', () => {
  const refused = new Error('connection refused')
  const lost = new Error('response lost')
  const noEffectWhenRefused: OutcomeClassifier = (outcome) =>
    outcome.kind === 'failure' && outcome.error === refused
      ? { completionCertainty: 'not-completed' }
      : {}
  const twice = definePolicy({
    name: 'twice',
    async wrap(_context, next) {
      await next()
      return next()
    },
  })

  it('survives a later attempt that had no effect', async () => {
    for (const { errors, expected } of [
      { errors: [lost, refused], expected: 'unknown' },
      { errors: [refused, lost], expected: 'unknown' },
      { errors: [refused, refused], expected: 'not-completed' },
    ]) {
      const recorder = createRecordingObserver()
      let calls = 0
      const outcome = await compose(twice).executeOutcome(
        () => {
          throw errors[calls++]
        },
        {
          semantics: { kind: 'keyed-idempotent', key: 'payment-1' },
          classifiers: [noEffectWhenRefused],
          observers: [recorder],
        },
      )
      expect(outcome.classification.completionCertainty).toBe(expected)
      // Each attempt still reports only its own evidence.
      expect(
        recorder.events.flatMap((event) =>
          event.type === 'attempt.settled' ? [event.classification.completionCertainty] : [],
        ),
      ).toEqual(errors.map((error) => (error === refused ? 'not-completed' : 'unknown')))
    }
  })

  it('lasts while an attempt is outstanding, then follows its actual result', async () => {
    for (const { waits, expected } of [
      { waits: false, expected: 'unknown' },
      { waits: true, expected: 'not-completed' },
    ]) {
      const time = createVirtualClock()
      const seen: string[] = []
      let answers = 0
      const policy = definePolicy({
        name: 'repeat after timeout',
        async wrap(_context, next) {
          await next({ deadline: Deadline.after(Duration.seconds(1), time) })
          const second = await next()
          seen.push(second.classification.completionCertainty)
          if (waits) await next.waitForOutstanding()
          return second
        },
      })
      const handle = compose(policy).start(
        async ({ attempt }) => {
          if (attempt.number === 1) await time.sleep(Duration.seconds(3))
          throw refused
        },
        {
          runtime: { time },
          semantics: { kind: 'read-only' },
          classifiers: [
            noEffectWhenRefused,
            (outcome, context) => {
              if (outcome.kind === 'failure' && !('attempt' in context)) answers++
            },
          ],
        },
      )
      await time.advanceByAsync(Duration.seconds(3))
      const outcome = await handle.outcome
      expect(seen).toEqual(['unknown'])
      expect(outcome.classification.completionCertainty).toBe(expected)
      // New evidence updates the certainty without consulting the classifiers again,
      // apart from the late result that the wait itself delivers.
      expect(answers).toBe(waits ? 2 : 1)
      await handle.quiescence
    }
  })
})
