import { describe, expect, it } from '@fixture/test-runner'
import { Deadline, Duration } from '@resilience/time'
import { createVirtualClock } from '@resilience/time/testing'
import {
  compose,
  definePolicy,
  UnsafeRepetitionError,
  type ClassifiedOutcome,
  type OperationSemantics,
  type OutcomeClassifier,
} from '../src/index.js'

const ATTEMPTS = 20_000
const second = Duration.seconds(1)
const readOnly: OperationSemantics = { kind: 'read-only' }
const idempotent: OperationSemantics = { kind: 'idempotent' }

const refused = new Error('no effect')
const lost = new Error('response lost')
const classifier: OutcomeClassifier = (outcome) =>
  outcome.kind === 'failure' && outcome.error === refused
    ? { retryability: 'retryable', completionCertainty: 'not-completed' }
    : {}

/** Repeats while it is safe, up to a number of attempts. */
const repeating = (attempts: number) =>
  definePolicy({
    name: 'repeating',
    async wrap(_context, next) {
      let outcome = await next()
      for (let index = 1; index < attempts; index++) {
        if (!next.shouldRepeat(outcome, { retryUnknown: true })) break
        outcome = await next()
      }
      return outcome
    },
  })

const valueOf = (outcome: ClassifiedOutcome<unknown> | undefined) =>
  outcome?.kind === 'success' ? outcome.value : outcome?.error

describe('sustained repetition', () => {
  // Rechecking every earlier attempt each time would exceed the test timeout.
  it('remembers an early uncertain effect after many attempts that had none', async () => {
    let attempts = 0
    const outcome = await compose(repeating(ATTEMPTS)).executeOutcome(
      () => {
        throw ++attempts === 1 ? lost : refused
      },
      { semantics: idempotent, classifiers: [classifier] },
    )
    expect(attempts).toBe(ATTEMPTS)
    expect(valueOf(outcome)).toBe(refused)
    expect(outcome.classification.completionCertainty).toBe('unknown')
  })

  it('refuses non-idempotent work as soon as an effect is possible', async () => {
    for (const [last, reason] of [
      ['paid', 'prior-completion'],
      [lost, 'unknown-completion'],
    ] as const) {
      let attempts = 0
      const insisting = definePolicy({
        name: 'insisting',
        async wrap(_context, next) {
          while (next.checkRepetition().eligible) await next()
          return next()
        },
      })
      const outcome = await compose(insisting).executeOutcome(
        () => {
          if (++attempts < 1_000) throw refused
          if (last === lost) throw last
          return last
        },
        { semantics: { kind: 'non-idempotent' }, classifiers: [classifier] },
      )
      expect(attempts).toBe(1_000)
      const error = outcome.kind === 'rejected' ? outcome.error : undefined
      if (!UnsafeRepetitionError.is(error)) throw new Error('Expected a denied repetition')
      expect(error.reason).toBe(reason)
      expect(valueOf(error.priorOutcome)).toBe(last)
    }
  })

  it('denies overlap with a late attempt, then shares its result between waits', async () => {
    const time = createVirtualClock()
    const started = Promise.withResolvers<void>()
    const stuck = Promise.withResolvers<string>()
    const eligibility: unknown[] = []
    const waits: unknown[] = []
    const polling = definePolicy({
      name: 'polling',
      async wrap(_context, next) {
        for (let index = 1; index < 1_000; index++) await next()
        const outcome = await next({ deadline: Deadline.after(second, time) })
        eligibility.push(next.checkRepetition())
        const concurrent = await Promise.all([next.waitForOutstanding(), next.waitForOutstanding()])
        waits.push(...concurrent.map(valueOf), await next.waitForOutstanding())
        eligibility.push(next.checkRepetition())
        return outcome
      },
    })
    const handle = compose(polling).start(
      ({ attempt }) => {
        if (attempt.number < 1_000) return 'early'
        started.resolve()
        return stuck.promise
      },
      { semantics: idempotent, runtime: { time } },
    )
    await started.promise
    await time.advanceByAsync(second)
    expect(eligibility).toEqual([{ eligible: false, reason: 'unsafe-overlap' }])
    expect(handle.outstandingWork).toBe(1)
    stuck.resolve('late')
    await handle.quiescence
    expect(handle.outstandingWork).toBe(0)
    expect(waits).toEqual(['late', 'late', undefined])
    expect(eligibility.at(-1)).toEqual({ eligible: true })
    expect(time.pendingTimerCount).toBe(0)
  })
})

describe('results that an interrupted call gave up', () => {
  it('reports the first success, or else the last failure, to one later wait', async () => {
    for (const [results, expected] of [
      [['failure 1', 'success 2', 'success 3', 'failure 4'], 'success 2'],
      [['failure 1', 'failure 2', 'failure 3'], 'failure 3'],
    ] as const) {
      const time = createVirtualClock()
      const waits: unknown[] = []
      const patient = definePolicy({
        name: 'patient',
        async wrap(_context, next) {
          // This result is delivered, so no later wait can report it.
          await next()
          const outcome = await next({ deadline: Deadline.after(second, time) })
          waits.push(
            outcome.kind,
            valueOf(await next.waitForOutstanding()),
            await next.waitForOutstanding(),
          )
          return outcome
        },
      })
      let entered = 0
      const collecting = definePolicy({
        name: 'collecting',
        async wrap(_context, next) {
          if (++entered === 1) return next()
          let outcome = await next()
          for (let index = 1; index < results.length; index++) outcome = await next()
          await time.sleep(Duration.seconds(2))
          return outcome
        },
      })
      const handle = compose(patient, collecting).start(
        async ({ attempt }) => {
          const result = attempt.number === 1 ? 'success 1' : results[attempt.number - 2]
          if (result?.startsWith('success') !== true) throw result
          return result
        },
        { semantics: readOnly, runtime: { time } },
      )
      await time.advanceByAsync(Duration.milliseconds(1))
      await time.advanceByAsync(second)
      expect(waits).toEqual(['timeout', expected, undefined])
      await time.advanceByAsync(Duration.seconds(2))
      await handle.quiescence
    }
  })

  it('ends one wait without disturbing another or losing the result', async () => {
    const time = createVirtualClock()
    const stuck = Promise.withResolvers<string>()
    const controller = new AbortController()
    const waits: unknown[] = []
    const waiting = definePolicy({
      name: 'waiting',
      async wrap(_context, next) {
        const outcome = await next({ deadline: Deadline.after(second, time) })
        const interrupted = next.waitForOutstanding({ signal: controller.signal })
        const remaining = next.waitForOutstanding()
        waits.push((await interrupted)?.kind)
        waits.push(valueOf(await remaining), await next.waitForOutstanding())
        return outcome
      },
    })
    const handle = compose(waiting).start(() => stuck.promise, { runtime: { time } })
    await time.advanceByAsync(second)
    controller.abort()
    await time.advanceByAsync(Duration.zero)
    expect(waits).toEqual(['cancelled'])
    stuck.resolve('late')
    await handle.quiescence
    expect(waits).toEqual(['cancelled', 'late', undefined])
  })

  it('reaches a wait that an observer starts as the abandoned attempt settles', async () => {
    for (const stop of ['before settling', 'while settling'] as const) {
      const time = createVirtualClock()
      const work = Promise.withResolvers<string>()
      const controller = new AbortController()
      let startWait = () => {}
      const waits: unknown[] = []
      const observed = definePolicy({
        name: 'observed',
        async wrap(_context, next) {
          const wait = Promise.withResolvers<ClassifiedOutcome<unknown> | undefined>()
          startWait = () => wait.resolve(next.waitForOutstanding())
          const outcome = await next({ signal: controller.signal })
          waits.push(outcome.kind, valueOf(await wait.promise), await next.waitForOutstanding())
          return outcome
        },
      })
      const handle = compose(observed).start(() => work.promise, {
        runtime: { time },
        observers: [
          {
            types: ['attempt.settled'],
            onEvent() {
              controller.abort()
              startWait()
            },
          },
        ],
      })
      if (stop === 'before settling') controller.abort()
      await time.advanceByAsync(Duration.zero)
      work.resolve('late')
      await handle.quiescence
      expect(waits).toEqual(['cancelled', 'late', undefined])
    }
  })
})
