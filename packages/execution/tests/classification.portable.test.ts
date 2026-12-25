import { describe, expect, it } from '@fixture/test-runner'
import { classifyOutcome, execute, executeOutcome } from '../src/index.js'
import type { ExecutionDiagnostic } from '../src/index.js'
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
      error: applicationError,
      classification: {
        retryability: 'retryable',
        healthImpact: 'unknown',
        failureCategory: 'unknown',
        completionCertainty: 'unknown',
      },
    })
    expect(diagnostics.map(({ type, subject, error }) => ({ type, subject, error }))).toEqual([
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
    const refusal = new Error('refused')
    const context = await execute((attempt) => attempt)
    const classification = classifyOutcome({
      outcome: { kind: 'rejected', error: refusal },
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
})
