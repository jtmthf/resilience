import { describe, expect, it } from '@fixture/test-runner'
import { CancellationError, ResilienceError } from '@resiliencejs/cancellation'
import { Deadline, Duration } from '@resiliencejs/time'
import { createVirtualClock } from '@resiliencejs/time/testing'
import {
  AttributeKey,
  Attributes,
  compose,
  ContinuationClosedError,
  definePolicy,
  execute,
  failure,
  rejected,
  RejectionError,
  StorageKey,
  UnsafeRepetitionError,
  type Continuation,
  type Outcome,
  type Policy,
  type PolicyContext,
} from '../src/index.js'
import { createRecordingObserver } from '../src/testing.js'

const successClassification = {
  retryability: 'non-retryable',
  healthImpact: 'healthy',
  completionCertainty: 'completed',
} as const

const workFailureClassification = {
  retryability: 'unknown',
  healthImpact: 'unknown',
  failureCategory: 'unknown',
  completionCertainty: 'unknown',
} as const

const preInvocationCancelledClassification = {
  retryability: 'non-retryable',
  healthImpact: 'neutral',
  failureCategory: 'cancelled',
  completionCertainty: 'not-completed',
} as const

/** Logs entry and exit around the rest of the pipeline. */
function tracing(name: string, log: string[]): Policy {
  return definePolicy({
    name,
    async wrap(_context, next) {
      log.push(`enter ${name}`)
      const outcome = await next()
      log.push(`exit ${name}`)
      return outcome
    },
  })
}

describe('wrapping', () => {
  it('nests policies in declaration order, outermost first', async () => {
    const log: string[] = []
    const pipeline = compose(tracing('outer', log), tracing('inner', log))
    expect(await pipeline.execute(() => log.push('work'))).toBe(3)
    expect(log).toEqual(['enter outer', 'enter inner', 'work', 'exit inner', 'exit outer'])
  })

  it('identifies each invocation apart from its policy, operation and attempt', async () => {
    const contexts: PolicyContext[] = []
    const recording = definePolicy({
      name: 'recording',
      instance: 'payments',
      wrap(context, next) {
        contexts.push(context)
        return next()
      },
    })
    const pipeline = compose(recording, recording)
    const attempts = [await pipeline.execute((ctx) => ctx), await pipeline.execute((ctx) => ctx)]
    expect(contexts.map(({ policy }) => [policy.name, policy.instance])).toEqual(
      Array(4).fill(['recording', 'payments']),
    )
    expect(contexts.map(({ operation }) => operation)).toEqual(
      attempts.flatMap(({ operation }) => [operation, operation]),
    )
    const ids = [
      ...contexts.map(({ policy }) => policy.id),
      ...attempts.flatMap(({ operation, attempt }) => [operation.id, attempt.id]),
    ]
    expect(new Set(ids).size).toBe(8)
  })

  it('applies attribute overrides downstream only', async () => {
    const key = new AttributeKey<string>('tenant')
    const seen: unknown[] = []
    const labelling = (label: string) =>
      definePolicy({
        name: label,
        async wrap(context, next) {
          seen.push(context.attributes.get(key))
          const outcome = await next(context.withAttribute(key, label))
          seen.push(context.attributes.get(key))
          return outcome
        },
      })
    const attributes = new Attributes().with(key, 'caller')
    const pipeline = compose(labelling('outer'), labelling('inner'))
    expect(await pipeline.execute((ctx) => ctx.attributes.get(key), { attributes })).toBe('inner')
    expect(seen).toEqual(['caller', 'outer', 'outer', 'caller'])
  })

  it('protects every other context field from overrides', async () => {
    let received: PolicyContext | undefined
    const overriding = definePolicy({
      name: 'overriding',
      wrap(context, next) {
        received = context
        for (const field of ['operation', 'policy', 'runtime', 'attributes', 'storage']) {
          expect(Reflect.set(context, field, {})).toBe(false)
        }
        expect(Reflect.set(context.policy, 'name', 'other')).toBe(false)
        expect(Reflect.set(context.storage, 'get', () => {})).toBe(false)
        const forged = { operation: {}, attempt: {}, runtime: {} }
        return next(Object.assign({ attributes: context.attributes }, forged))
      },
    })
    const context = await compose(overriding).execute((ctx) => ctx)
    expect(context.operation).toBe(received?.operation)
    expect(context.runtime).toBe(received?.runtime)
    expect(context.attempt.operationId).toBe(context.operation.id)
    expect(context.attempt.number).toBe(1)
  })
})

class CircuitOpenError extends RejectionError {
  override readonly code = 'ERR_CIRCUIT_OPEN'
}

function unexpectedWork(): never {
  throw new Error('The work must not run')
}

describe('outcomes', () => {
  it('finishes a refusal without an attempt and preserves its error', async () => {
    const error = new CircuitOpenError('The circuit is open', { cause: 'probe failed' })
    const refusing = definePolicy({
      name: 'circuit',
      instance: 'payments',
      wrap: () => Promise.resolve(rejected(error)),
    })
    const recorder = createRecordingObserver()
    const pipeline = compose(refusing)
    const outcome = await pipeline.executeOutcome(unexpectedWork, { observers: [recorder] })
    expect(outcome.kind).toBe('rejected')
    if (outcome.kind === 'rejected') expect(outcome.error).toBe(error)
    expect(outcome.policy?.name).toBe('circuit')
    expect(outcome.policy?.instance).toBe('payments')
    expect(recorder.events.map((event) => event.type)).toEqual([
      'operation.started',
      'policy.entered',
      'policy.exited',
      'operation.settled',
      'operation.quiescent',
    ])
    await expect(pipeline.execute(unexpectedWork)).rejects.toBe(error)
  })

  it('identifies a rejection by its own guard and its wider families', () => {
    const base = new RejectionError()
    expect(base.code).toBe('ERR_REJECTED')
    const error = new CircuitOpenError('open', { cause: base })
    expect(error.code).toBe('ERR_CIRCUIT_OPEN')
    expect(error.cause).toBe(base)
    for (const value of [base, error]) {
      expect(RejectionError.is(value)).toBe(true)
      expect(ResilienceError.is(value)).toBe(true)
    }
    for (const value of [new Error('offline'), undefined, 'rejected']) {
      expect(RejectionError.is(value)).toBe(false)
    }
  })

  it('attributes a replayed outcome to the policy that supplied it', async () => {
    let saved: Outcome<unknown> | undefined
    const cache = definePolicy({
      name: 'cache',
      async wrap<T>(_context: PolicyContext, next: () => Promise<Outcome<T>>) {
        // Only operations with the same result type share this cache.
        saved ??= await next()
        return saved as Outcome<T>
      },
    })
    let calls = 0
    const pipeline = compose(cache)
    const load = () => ++calls
    const miss = await pipeline.executeOutcome(load)
    const hit = await pipeline.executeOutcome(load)
    expect(calls).toBe(1)
    expect(miss).toEqual({ kind: 'success', value: 1, classification: successClassification })
    expect(hit.kind === 'success' && hit.value).toBe(1)
    expect(hit.policy?.name).toBe('cache')
    expect(miss.policy).toBe(undefined)
  })

  it('keeps the innermost source when outer policies pass an outcome through', async () => {
    const error = { code: 42 }
    const failing = definePolicy({ name: 'inner', wrap: () => Promise.resolve(failure(error)) })
    const outcome = await compose(tracing('outer', []), failing).executeOutcome(unexpectedWork)
    expect(outcome.kind === 'failure' && outcome.error).toBe(error)
    expect(outcome.policy?.name).toBe('inner')
  })

  it('leaves the outcome of the work unattributed', async () => {
    const pipeline = compose(tracing('outer', []), tracing('inner', []))
    const error = new Error('offline')
    expect(await pipeline.executeOutcome(() => 'paid')).toEqual({
      kind: 'success',
      value: 'paid',
      classification: successClassification,
    })
    expect(await pipeline.executeOutcome(() => Promise.reject(error))).toEqual({
      kind: 'failure',
      failureSource: 'application',
      error,
      classification: workFailureClassification,
    })
    await expect(pipeline.execute(() => Promise.reject(error))).rejects.toBe(error)
  })

  it('converts an unexpected policy exception into a failure from that policy', async () => {
    for (const error of [new Error('defect'), undefined]) {
      for (const wrap of [
        () => {
          throw error
        },
        () => Promise.reject(error),
      ]) {
        const seen: Outcome<unknown>[] = []
        const inspecting = definePolicy({
          name: 'inspecting',
          async wrap(_context, next) {
            const outcome = await next()
            seen.push(outcome)
            return outcome
          },
        })
        const pipeline = compose(inspecting, definePolicy({ name: 'broken', wrap }))
        const outcome = await pipeline.executeOutcome(unexpectedWork)
        expect(outcome.kind).toBe('failure')
        if (outcome.kind === 'failure') expect(outcome.error).toBe(error)
        expect(outcome.policy?.name).toBe('broken')
        expect(seen).toEqual([outcome])
        await expect(pipeline.execute(unexpectedWork)).rejects.toBe(error)
      }
    }
  })
})

it('treats a policy that returns no outcome as a policy failure', async () => {
  const forgetful = definePolicy({
    name: 'forgetful',
    wrap: () => Promise.resolve(undefined as never),
  })
  const outcome = await compose(forgetful).executeOutcome(unexpectedWork)
  expect(outcome.kind).toBe('failure')
  if (outcome.kind === 'failure') expect(outcome.error).toBeInstanceOf(TypeError)
  expect(outcome.policy?.name).toBe('forgetful')
})

describe('continuations', () => {
  /** Exposes its continuation, then returns without calling it. */
  function leaking(saved: Continuation<unknown>[]): Policy {
    return definePolicy({
      name: 'leaking',
      wrap(_context, next) {
        saved.push(next)
        return Promise.resolve(rejected(new RejectionError()))
      },
    })
  }

  it('refuses a retained continuation once its policy returns or throws', async () => {
    const saved: Continuation<unknown>[] = []
    const recorder = createRecordingObserver()
    const entered: string[] = []
    const throwing = definePolicy({
      name: 'throwing',
      wrap(_context, next) {
        saved.push(next)
        throw new Error('defect')
      },
    })
    for (const policy of [leaking(saved), throwing]) {
      const pipeline = compose(policy, tracing('downstream', entered))
      await pipeline.executeOutcome(unexpectedWork, { observers: [recorder] })
    }
    expect(saved.length).toBe(2)
    for (const next of saved) {
      const outcome = await next()
      expect(outcome.kind).toBe('rejected')
      if (outcome.kind === 'rejected') {
        expect(ContinuationClosedError.is(outcome.error)).toBe(true)
        expect(RejectionError.is(outcome.error)).toBe(true)
        expect(outcome.error.code).toBe('ERR_CONTINUATION_CLOSED')
      }
    }
    expect(entered).toEqual([])
    expect(recorder.events.length).toBe(10)
  })

  it('refuses an inner continuation once an outer policy returns', async () => {
    let resume = () => {}
    const paused = new Promise<void>((resolve) => {
      resume = resolve
    })
    let late: Promise<Outcome<unknown>> | undefined
    let outerView: Promise<Outcome<unknown>> | undefined
    const impatient = definePolicy({
      name: 'impatient',
      wrap(_context, next) {
        outerView = next()
        return Promise.resolve(rejected(new RejectionError()))
      },
    })
    const delaying = definePolicy({
      name: 'delaying',
      async wrap(_context, next) {
        await paused
        const outcome = next()
        late = outcome
        return outcome
      },
    })
    const outcome = await compose(impatient, delaying).executeOutcome(unexpectedWork)
    expect(outcome.policy?.name).toBe('impatient')
    resume()
    await paused
    const refused = await late
    expect(refused?.kind === 'rejected' && refused.error.code).toBe('ERR_CONTINUATION_CLOSED')
    // The kernel refused the call, so neither policy is its source.
    expect((await outerView)?.policy).toBe(undefined)
  })

  it('starts the work once however a policy repeats it', async () => {
    const sequential = definePolicy({
      name: 'sequential',
      async wrap(_context, next) {
        await next()
        return next()
      },
    })
    const concurrent = definePolicy({
      name: 'concurrent',
      async wrap(_context, next) {
        const [, second] = await Promise.all([next(), next()])
        return second
      },
    })
    const cases = [
      {
        expected: [
          [
            compose(sequential),
            [
              'operation.started',
              'policy.entered',
              'attempt.started',
              'attempt.settled',
              'repetition.denied',
              'policy.exited',
              'operation.settled',
              'operation.quiescent',
            ],
          ],
          [
            compose(sequential, tracing('inner', [])),
            [
              'operation.started',
              'policy.entered',
              'policy.entered',
              'attempt.started',
              'attempt.settled',
              'policy.exited',
              'policy.entered',
              'repetition.denied',
              'policy.exited',
              'policy.exited',
              'operation.settled',
              'operation.quiescent',
            ],
          ],
        ],
      },
      {
        expected: [
          [
            compose(concurrent),
            [
              'operation.started',
              'policy.entered',
              'attempt.started',
              'repetition.denied',
              'attempt.settled',
              'policy.exited',
              'operation.settled',
              'operation.quiescent',
            ],
          ],
          [
            compose(concurrent, tracing('inner', [])),
            [
              'operation.started',
              'policy.entered',
              'policy.entered',
              'attempt.started',
              'policy.entered',
              'repetition.denied',
              'attempt.settled',
              'policy.exited',
              'policy.exited',
              'policy.exited',
              'operation.settled',
              'operation.quiescent',
            ],
          ],
        ],
      },
    ] as const

    for (const { expected } of cases) {
      for (const [pipeline, expectedTypes] of expected) {
        const recorder = createRecordingObserver()
        let calls = 0
        const work = async () => {
          calls++
          await Promise.resolve()
          throw new Error('offline')
        }
        const outcome = await pipeline.executeOutcome(work, { observers: [recorder] })
        expect(outcome.kind).toBe('rejected')
        if (outcome.kind === 'rejected') {
          expect(UnsafeRepetitionError.is(outcome.error)).toBe(true)
          expect(RejectionError.is(outcome.error)).toBe(true)
          expect(outcome.error.code).toBe('ERR_UNSAFE_REPETITION')
        }
        expect(outcome.policy).toBe(undefined)
        expect(calls).toBe(1)
        expect(recorder.events.map((event) => event.type)).toEqual(expectedTypes)
      }
    }
  })

  it('can be called again when an inner policy answers without the work', async () => {
    let refusals = 0
    const refusingOnce = definePolicy({
      name: 'refusing once',
      wrap: (_context, next) =>
        refusals++ === 0 ? Promise.resolve(rejected(new RejectionError())) : next(),
    })
    const repeating = definePolicy({
      name: 'repeating',
      async wrap(_context, next) {
        const first = await next()
        return first.kind === 'rejected' ? next() : first
      },
    })
    const attempt = await compose(repeating, refusingOnce).execute((ctx) => ctx.attempt)
    expect(refusals).toBe(2)
    expect(attempt.number).toBe(1)
  })
})

describe('composition', () => {
  it('inserts the policies of nested pipelines in place', async () => {
    const log: string[] = []
    const [a, b, c, d] = ['a', 'b', 'c', 'd'].map((name) => tracing(name, log)) as [
      Policy,
      Policy,
      Policy,
      Policy,
    ]
    const inner = compose(b, c)
    const nested = compose(a, compose(compose(), inner), d)
    const contexts = [await nested.execute((ctx) => ctx.operation.id)]
    const nestedLog = log.splice(0)
    contexts.push(await compose(a, b, c, d).execute((ctx) => ctx.operation.id))
    expect(nestedLog).toEqual(log)
    expect(log.slice(0, 4)).toEqual(['enter a', 'enter b', 'enter c', 'enter d'])
    expect(nested.policies).toEqual([a, b, c, d])
    expect(new Set(contexts).size).toBe(2)
  })

  it('leaves existing pipelines unchanged', async () => {
    const log: string[] = []
    const policies = [tracing('first', log)]
    const pipeline = compose(...policies)
    policies.push(tracing('late', log))
    compose(tracing('outer', log), pipeline, tracing('inner', log))
    expect(Object.isFrozen(pipeline)).toBe(true)
    expect(Object.isFrozen(pipeline.policies)).toBe(true)
    await pipeline.execute(() => {})
    expect(log).toEqual(['enter first', 'exit first'])
  })

  it('accepts a structural policy and preserves its instance state', async () => {
    class Counter implements Policy {
      readonly name = 'counter'
      #calls = 0
      get calls() {
        return this.#calls
      }
      wrap<T>(_context: PolicyContext, next: Continuation<T>) {
        this.#calls++
        return next()
      }
    }
    const direct = new Counter()
    const defined = new Counter()
    const pipeline = compose(direct, definePolicy(defined))
    await Promise.all([pipeline.execute(() => {}), compose(direct, pipeline).execute(() => {})])
    expect(direct.calls).toBe(3)
    expect(defined.calls).toBe(2)
  })

  it('separates instance, operation and invocation state under concurrent reuse', async () => {
    const entries = new StorageKey('entries', () => ({ count: 0 }))
    const sameName = new StorageKey('entries', () => ({ count: 0 }))
    const positions: number[] = []
    let instanceCount = 0
    const counting = definePolicy({
      name: 'counting',
      async wrap(context, next) {
        instanceCount++
        const stored = context.storage.get(entries)
        const position = ++stored.count
        await Promise.resolve()
        const outcome = await next()
        positions.push(position)
        // The inner position has counted itself by now, and no other operation has.
        expect(context.storage.get(entries)).toBe(stored)
        expect(stored.count).toBe(2)
        expect(context.withAttribute(new AttributeKey('any'), 1).storage).toBe(context.storage)
        expect(context.storage.get(sameName).count).toBe(0)
        return outcome
      },
    })
    const pipeline = compose(counting, compose(counting))
    const results = await Promise.all([0, 1, 2].map((index) => pipeline.execute(() => index)))
    expect(results).toEqual([0, 1, 2])
    expect(instanceCount).toBe(6)
    expect(positions.sort((left, right) => left - right)).toEqual([1, 1, 1, 2, 2, 2])
  })
})

describe('cancellation', () => {
  const budget = Duration.seconds(1)

  it('skips every policy when the submission is already cancelled', async () => {
    const log: string[] = []
    const reason = { stop: true }
    const outcome = await compose(tracing('outer', log)).executeOutcome(unexpectedWork, {
      signal: AbortSignal.abort(reason),
    })
    expect(outcome).toEqual({
      kind: 'cancelled',
      error: reason,
      classification: preInvocationCancelledClassification,
    })
    expect(log).toEqual([])
  })

  it('starts nothing downstream once the operation is cancelled', async () => {
    const log: string[] = []
    const controller = new AbortController()
    let downstream: Promise<Outcome<unknown>> | undefined
    const cancelling = definePolicy({
      name: 'cancelling',
      wrap(_context, next) {
        controller.abort('stop')
        const outcome = next()
        downstream = outcome
        return outcome
      },
    })
    const pipeline = compose(cancelling, tracing('inner', log))
    const outcome = await pipeline.executeOutcome(unexpectedWork, { signal: controller.signal })
    const expected = {
      kind: 'cancelled',
      error: 'stop',
      classification: preInvocationCancelledClassification,
    }
    expect(outcome).toEqual(expected)
    expect(await downstream).toEqual(expected)
    expect(log).toEqual([])
  })

  it('settles at the deadline while a policy is still waiting', async () => {
    const time = createVirtualClock()
    const waiting = definePolicy({ name: 'waiting', wrap: () => new Promise<never>(() => {}) })
    const result = compose(waiting).executeOutcome(unexpectedWork, {
      runtime: { time },
      deadline: Deadline.after(budget, time),
    })
    time.advanceBy(budget)
    const outcome = await result
    expect(outcome.kind).toBe('timeout')
    expect(outcome.policy).toBe(undefined)
  })

  it('prefers an expired deadline to an answer from a policy', async () => {
    const clock = createVirtualClock()
    const timers = createVirtualClock()
    // Timers never fire here, so only the monotonic check can enforce the deadline.
    const time = {
      monotonicNow: () => clock.monotonicNow(),
      wallNow: () => clock.wallNow(),
      schedule: timers.schedule.bind(timers),
      sleep: timers.sleep.bind(timers),
    }
    const late = definePolicy({
      name: 'late',
      wrap() {
        clock.advanceBy(budget)
        return Promise.resolve(rejected(new RejectionError()))
      },
    })
    const outcome = await compose(late).executeOutcome(unexpectedWork, {
      runtime: { time },
      deadline: Deadline.after(budget, time),
    })
    expect(outcome.kind).toBe('timeout')
  })

  it('gives the caller of an interrupted policy the interruption, whatever the policy did', async () => {
    const defect = new Error('defect')
    const responses = [
      { name: 'throws the reason', exits: 'interrupted', diagnostics: [] },
      { name: 'answers', exits: 'success', diagnostics: [] },
      { name: 'fails with the reason', exits: 'failure', diagnostics: [] },
      { name: 'reports another reason', exits: 'interrupted', diagnostics: [] },
      { name: 'throws a defect', exits: 'failure', diagnostics: ['policy.failed'] },
    ] as const
    for (const kind of ['timeout', 'cancelled'] as const) {
      for (const response of responses) {
        const time = createVirtualClock()
        const controller = new AbortController()
        const recorder = createRecordingObserver()
        const diagnostics: string[] = []
        let received: Outcome<unknown> | undefined
        let reason: unknown
        const limiting = definePolicy({
          name: 'limiting',
          wrap: (_context, next) =>
            next(
              kind === 'timeout'
                ? { deadline: Deadline.after(budget, time) }
                : { signal: controller.signal },
            ),
        })
        const enclosing = definePolicy({
          name: 'enclosing',
          async wrap(_context, next) {
            const outcome = await next()
            received = outcome
            return outcome
          },
        })
        const sleeping = definePolicy({
          name: 'sleeping',
          async wrap<T>({ runtime, signal }: PolicyContext, next: Continuation<T>) {
            const answer = await next()
            try {
              const sleep = runtime.time.sleep(Duration.seconds(60), signal)
              if (kind === 'timeout') time.advanceBy(budget)
              else controller.abort('stop')
              await sleep
            } catch (error) {
              reason = error
              if (response.name === 'throws the reason') throw error
              if (response.name === 'throws a defect') throw defect
              if (response.name === 'fails with the reason') return failure(error)
              if (response.name === 'reports another reason') return { kind, error: defect }
            }
            return answer
          },
        })
        const handle = compose(limiting, enclosing, sleeping).start(() => 'value', {
          runtime: { time },
          observers: [recorder],
          onDiagnostic: ({ type }) => void diagnostics.push(type),
        })
        expect((await handle.outcome).kind).toBe(kind)
        await handle.quiescence

        expect(received?.kind).toBe(kind)
        expect(received?.kind !== 'success' && received?.error).toBe(reason)
        expect(received?.policy).toBe(undefined)
        const exits = recorder.events.flatMap((event) =>
          event.type === 'policy.exited' ? [[event.policyName, event.outcome]] : [],
        )
        expect(Object.fromEntries(exits)).toEqual({
          limiting: kind,
          enclosing: kind,
          sleeping: response.exits === 'interrupted' ? kind : response.exits,
        })
        expect(diagnostics).toEqual(response.diagnostics)
      }
    }
  })

  it('classifies an interruption once as it passes through policies', async () => {
    const time = createVirtualClock()
    const forward = (name: string) => definePolicy({ name, wrap: (_context, next) => next() })
    const limiting = definePolicy({
      name: 'limiting',
      wrap: (_context, next) => next({ deadline: Deadline.after(budget, time) }),
    })
    const classified: Outcome<unknown>[] = []
    let finish = () => {}
    const pending = new Promise<void>((resolve) => {
      finish = resolve
    })
    const handle = compose(limiting, forward('outer'), forward('inner')).start(() => pending, {
      runtime: { time },
      classifiers: [(outcome) => void classified.push(outcome)],
    })
    time.advanceBy(budget)
    await handle.outcome
    finish()
    await handle.quiescence
    // The caller's timeout, the late attempt, then the timeout shared by both inner policies.
    expect(classified.map(({ kind }) => kind)).toEqual(['timeout', 'success', 'timeout'])
  })

  it('attaches child operations to a policy context', async () => {
    const time = createVirtualClock()
    const deadline = Deadline.after(budget, time)
    let inherited: Deadline | undefined
    const probing = definePolicy({
      name: 'probing',
      async wrap(context, next) {
        inherited = await execute((child) => child.deadline, { parent: context })
        return next()
      },
    })
    await compose(probing).execute(() => {}, { runtime: { time }, deadline })
    expect(inherited).toBe(deadline)
  })

  it('cancels work that an answering policy left running and tracks it to quiescence', async () => {
    let finish = () => {}
    const pending = new Promise<void>((resolve) => {
      finish = resolve
    })
    let signal: AbortSignal | undefined
    const hasty = definePolicy({
      name: 'hasty',
      wrap(_context, next) {
        void next()
        return Promise.resolve(rejected(new RejectionError()))
      },
    })
    const recorder = createRecordingObserver()
    const handle = compose(hasty).start(
      (context) => {
        signal = context.signal
        return pending
      },
      { observers: [recorder] },
    )
    expect((await handle.outcome).kind).toBe('rejected')
    expect(signal?.aborted).toBe(true)
    expect(CancellationError.is(signal?.reason)).toBe(true)
    expect(handle.outstandingWork).toBe(1)
    finish()
    await handle.quiescence
    expect(handle.outstandingWork).toBe(0)
    expect(
      recorder.events.map((event) =>
        event.type === 'attempt.settled' ? [event.type, event.outcome, event.late] : event.type,
      ),
    ).toEqual([
      'operation.started',
      'policy.entered',
      'attempt.started',
      'scope.cancelled',
      'policy.exited',
      'operation.settled',
      ['attempt.settled', 'success', true],
      'operation.quiescent',
    ])
  })
})
