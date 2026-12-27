import { describe, expect, it } from '@fixture/test-runner'
import {
  checkRepetition,
  compose,
  definePolicy,
  execute,
  executeOutcome,
  start,
  type AttemptEvidence,
  type OperationSemantics,
  type RepetitionEligibility,
} from '../src/index.js'
import { Deadline, Duration } from '@resiliencejs/time'
import { createVirtualClock } from '@resiliencejs/time/testing'
import { createRecordingObserver } from '../src/testing.js'

const outstanding: AttemptEvidence = { status: 'outstanding' }
const completed: AttemptEvidence = { status: 'settled', completionCertainty: 'completed' }
const notCompleted: AttemptEvidence = { status: 'settled', completionCertainty: 'not-completed' }
const unknown: AttemptEvidence = { status: 'settled', completionCertainty: 'unknown' }

const eligible: RepetitionEligibility = { eligible: true }
const priorCompletion: RepetitionEligibility = { eligible: false, reason: 'prior-completion' }
const unknownCompletion: RepetitionEligibility = { eligible: false, reason: 'unknown-completion' }
const unsafeOverlap: RepetitionEligibility = { eligible: false, reason: 'unsafe-overlap' }
const keyMismatch: RepetitionEligibility = { eligible: false, reason: 'key-mismatch' }

describe('repetition eligibility', () => {
  it('requires evidence of no effect before repeating non-idempotent work', () => {
    for (const semantics of [undefined, { kind: 'non-idempotent' }] as const) {
      const check = (...attempts: AttemptEvidence[]) => checkRepetition({ semantics, attempts })
      expect(check()).toEqual(eligible)
      expect(check(notCompleted)).toEqual(eligible)
      expect(check(notCompleted, notCompleted)).toEqual(eligible)
      expect(check(completed)).toEqual(priorCompletion)
      expect(check(unknown)).toEqual(unknownCompletion)
      expect(check(outstanding)).toEqual(unsafeOverlap)
      expect(check(notCompleted, outstanding)).toEqual(unsafeOverlap)
    }
  })

  it('retains earlier uncertainty and reports the denial that waiting cannot resolve', () => {
    const check = (...attempts: AttemptEvidence[]) => checkRepetition({ attempts })
    expect(check(unknown, notCompleted)).toEqual(unknownCompletion)
    expect(check(notCompleted, unknown)).toEqual(unknownCompletion)
    expect(check(outstanding, completed)).toEqual(priorCompletion)
    expect(check(unknown, completed)).toEqual(priorCompletion)
    expect(check(unknown, outstanding)).toEqual(unknownCompletion)
  })

  it('allows repeating and overlapping read-only work unless overlap is declared unsafe', () => {
    const attempts = [completed, unknown, notCompleted]
    const readOnly: OperationSemantics = { kind: 'read-only' }
    expect(checkRepetition({ semantics: readOnly, attempts })).toEqual(eligible)
    expect(checkRepetition({ semantics: readOnly, attempts: [...attempts, outstanding] })).toEqual(
      eligible,
    )
    const serial: OperationSemantics = { kind: 'read-only', concurrencySafe: false }
    expect(checkRepetition({ semantics: serial, attempts })).toEqual(eligible)
    expect(checkRepetition({ semantics: serial, attempts: [outstanding] })).toEqual(unsafeOverlap)
  })

  it('requires explicit concurrency safety before overlapping idempotent mutations', () => {
    const declarations = [
      { kind: 'idempotent' },
      { kind: 'keyed-idempotent', key: 'payment-1' },
    ] as const
    for (const semantics of declarations) {
      const attempts = [completed, unknown, notCompleted]
      expect(checkRepetition({ semantics, attempts })).toEqual(eligible)
      const overlapping = [...attempts, outstanding]
      expect(checkRepetition({ semantics, attempts: overlapping })).toEqual(unsafeOverlap)
      expect(
        checkRepetition({
          semantics: { ...semantics, concurrencySafe: false },
          attempts: overlapping,
        }),
      ).toEqual(unsafeOverlap)
      expect(
        checkRepetition({
          semantics: { ...semantics, concurrencySafe: true },
          attempts: overlapping,
        }),
      ).toEqual(eligible)
    }
  })

  it('denies a different key unless the earlier attempt had no effect', () => {
    const semantics: OperationSemantics = {
      kind: 'keyed-idempotent',
      key: 'payment-1',
      concurrencySafe: true,
    }
    for (const evidence of [completed, unknown, outstanding]) {
      expect(checkRepetition({ semantics, attempts: [{ ...evidence, key: 'payment-1' }] })).toEqual(
        eligible,
      )
      expect(
        checkRepetition({ semantics, attempts: [evidence, { ...evidence, key: 'payment-2' }] }),
      ).toEqual(keyMismatch)
    }
    expect(
      checkRepetition({ semantics, attempts: [{ ...notCompleted, key: 'payment-2' }] }),
    ).toEqual(eligible)
  })

  it('rejects invalid declarations from untyped callers', () => {
    const invalid: unknown[] = [
      { kind: 'keyed-idempotent' },
      { kind: 'keyed-idempotent', key: '' },
      { kind: 'keyed-idempotent', key: Symbol('operation id') },
      { kind: 'idempotent', key: 'payment-1' },
      { kind: 'read-only', key: 'payment-1' },
      { kind: 'non-idempotent', key: 'payment-1' },
      { kind: 'non-idempotent', concurrencySafe: true },
      { kind: 'idempotent', concurrencySafe: 'yes' },
      { kind: 'safe' },
      null,
    ]
    for (const semantics of invalid as OperationSemantics[]) {
      expect(() => checkRepetition({ semantics, attempts: [] })).toThrow(TypeError)
    }
  })

  it('treats unrecognized evidence as uncertain or outstanding', () => {
    const check = (evidence: unknown) =>
      checkRepetition({ attempts: [evidence as AttemptEvidence] })
    expect(check({ status: 'settled' })).toEqual(unknownCompletion)
    expect(check({})).toEqual(unsafeOverlap)
  })
})

describe('repetition after a timeout', () => {
  it('denies overlap until the timed-out work finishes, then judges its actual result', async () => {
    const time = createVirtualClock()
    let finish!: (value: string) => void
    const work = new Promise<string>((resolve) => {
      finish = resolve
    })
    const recorder = createRecordingObserver()
    const handle = start(() => work, {
      deadline: Deadline.after(Duration.milliseconds(10), time),
      runtime: { time },
      observers: [recorder],
    })
    await time.advanceByAsync(Duration.milliseconds(10))
    expect((await handle.outcome).kind).toBe('timeout')

    const gather = (): AttemptEvidence[] => {
      const settled = recorder.events.find((event) => event.type === 'attempt.settled')
      return settled
        ? [
            {
              status: 'settled',
              completionCertainty: settled.classification.completionCertainty,
            },
          ]
        : [outstanding]
    }
    expect(handle.outstandingWork).toBe(1)
    expect(checkRepetition({ attempts: gather() })).toEqual(unsafeOverlap)
    const semantics: OperationSemantics = { kind: 'idempotent' }
    expect(checkRepetition({ semantics, attempts: gather() })).toEqual(unsafeOverlap)

    finish('paid')
    await handle.quiescence
    expect(checkRepetition({ attempts: gather() })).toEqual(priorCompletion)
    expect(checkRepetition({ semantics, attempts: gather() })).toEqual(eligible)
  })
})

describe('declared operation semantics', () => {
  it('exposes one immutable declaration to every policy invocation and the attempt', async () => {
    const declared = { kind: 'keyed-idempotent', key: 'payment-1', concurrencySafe: true } as const
    const mutable: { kind: 'keyed-idempotent'; key: string; concurrencySafe: boolean } = {
      ...declared,
    }
    const seen: OperationSemantics[] = []
    const inspecting = definePolicy({
      name: 'inspecting',
      wrap(context, next) {
        seen.push(context.operation.semantics)
        mutable.key = 'payment-2'
        return next()
      },
    })
    await compose(inspecting, inspecting).execute(
      (context) => seen.push(context.operation.semantics),
      { semantics: mutable },
    )
    expect(seen).toEqual([declared, declared, declared])
    expect(seen.every((semantics) => Object.isFrozen(semantics))).toBe(true)
  })

  it('treats undeclared operations as non-idempotent, including children of declared ones', async () => {
    const undeclaredChild = await execute(
      (parent) => execute((context) => context.operation.semantics, { parent }),
      { semantics: { kind: 'keyed-idempotent', key: 'payment-1' } },
    )
    expect(undeclaredChild).toEqual({ kind: 'non-idempotent' })
    const declaredChild = await execute(
      (parent) =>
        execute((context) => context.operation.semantics, {
          parent,
          semantics: { kind: 'keyed-idempotent', key: 'receipt-1' },
        }),
      { semantics: { kind: 'keyed-idempotent', key: 'payment-1' } },
    )
    expect(declaredChild).toEqual({ kind: 'keyed-idempotent', key: 'receipt-1' })
  })

  it('refuses an invalid key before invoking the work', async () => {
    let calls = 0
    const recorder = createRecordingObserver()
    const options = {
      semantics: { kind: 'keyed-idempotent', key: '' },
      observers: [recorder],
    } as const
    expect(() => start(() => calls++, options)).toThrow(TypeError)
    const error: unknown = await executeOutcome(() => calls++, options).catch(
      (reason: unknown) => reason,
    )
    expect(error).toBeInstanceOf(TypeError)
    expect(calls).toBe(0)
    expect(recorder.events).toEqual([])
  })

  it('omits semantics and keys from lifecycle events', async () => {
    const recorder = createRecordingObserver()
    await execute(() => 'paid', {
      semantics: { kind: 'keyed-idempotent', key: 'payment-1' },
      observers: [recorder],
    })
    expect(recorder.events.length).toBe(5)
    for (const event of recorder.events) {
      expect('semantics' in event).toBe(false)
      expect(Object.values(event)).not.toContain('payment-1')
    }
  })
})
