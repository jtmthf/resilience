// Without observers, limits or a custom runtime, the kernel calls the work before it creates the
// operation. These check that nothing about the operation shows that.
import { describe, expect, it } from '@fixture/test-runner'
import {
  CancellationError,
  DeadlineExceededError,
  ScopeDisposedError,
} from '@resiliencejs/cancellation'
import {
  compose,
  definePolicy,
  execute,
  failure,
  idempotent,
  nonIdempotent,
  readOnly,
  success,
  type AttemptContext,
  type ClassifiedOutcome,
  type Policy,
} from '@resiliencejs/execution'
import { defineReaction, type Repetition, withReactionOf } from '@resiliencejs/execution/internal'
import { fixed, immediate } from '@resiliencejs/schedule'
import { Deadline, Duration, type MonotonicInstant } from '@resiliencejs/time'
import { systemTimeSource } from '@resiliencejs/time/system'
import { fallback, fallbackValue, retry, timeout } from '../src/index.js'

const semantics = readOnly()
const unavailable = new Error('unavailable')

/** Work that fails until its last call and passes each context to `inspect`. */
function failing(calls: number, inspect: (context: AttemptContext, call: number) => void) {
  let call = 0
  return async (context: AttemptContext): Promise<string> => {
    call++
    const current = call
    await Promise.resolve()
    inspect(context, current)
    if (current < calls) throw unavailable
    return 'value'
  }
}

/** Copies every property of a policy except for how it wraps its continuation. */
function definePolicyCopy(policy: Policy, onEnter: () => void): Policy {
  return {
    ...policy,
    wrap(_, next) {
      onEnter()
      return next()
    },
  }
}

describe('an operation whose work reads its context late', () => {
  it.each([1, 2, 3])('counts every attempt when call %i reads it first', async (reader) => {
    const seen: AttemptContext['attempt'][] = []
    let calls = 0
    const work = failing(Infinity, (context, call) => {
      calls = call
      if (call >= reader) seen.push(context.attempt)
    })
    const policy = retry({ schedule: immediate() })
    await expect(policy.execute(work, { semantics })).rejects.toBe(unavailable)
    expect(calls).toBe(3)
    const numbers = [1, 2, 3].slice(reader - 1)
    expect(seen.map(({ number }) => number)).toEqual(numbers)
    expect(seen.map(({ type }) => type)).toEqual(
      numbers.map((number) => (number === 1 ? 'initial' : 'retry')),
    )
    expect(new Set(seen.map(({ id }) => id)).size).toBe(numbers.length)
    expect(new Set(seen.map(({ operationId }) => operationId)).size).toBe(1)
  })

  it('gives the contexts of every attempt one identity, even once their work has finished', async () => {
    const contexts: AttemptContext[] = []
    const work = failing(3, (context) => contexts.push(context))
    const options = { semantics, name: 'load', dependency: 'catalog' }
    const running = retry({ schedule: immediate() }).execute(work, options)
    options.name = 'changed'
    await expect(running).resolves.toBe('value')
    const operations = contexts.map(({ operation }) => operation)
    expect(new Set(operations.map(({ id }) => id)).size).toBe(1)
    expect(operations[0]).toMatchObject({ name: 'load', dependency: 'catalog', semantics })
    expect(contexts.map(({ attempt }) => attempt.number)).toEqual([1, 2, 3])
  })

  it('reports when it and each attempt started, not when that was read', async () => {
    const before = systemTimeSource.monotonicNow()
    let called: MonotonicInstant | undefined
    let context: AttemptContext | undefined
    await execute(async (received: AttemptContext) => {
      called = systemTimeSource.monotonicNow()
      await systemTimeSource.sleep(Duration.milliseconds(20))
      context = received
    })
    const { operation, attempt } = context ?? expect.unreachable()
    const latest = called ?? expect.unreachable()
    expect(attempt.startedAt.since(before).nanoseconds).toBeGreaterThanOrEqual(0n)
    expect(latest.since(attempt.startedAt).nanoseconds).toBeGreaterThanOrEqual(0n)
    expect(operation.startedAt.equals(attempt.startedAt)).toBe(true)
  })

  it('closes its scope once the work finishes', async () => {
    let context: AttemptContext | undefined
    await execute(async (received: AttemptContext) => {
      context = received
    })
    const finished = context ?? expect.unreachable()
    const { signal } = finished
    expect(signal.aborted).toBe(true)
    expect(ScopeDisposedError.is(signal.reason)).toBe(true)
    expect(() => finished.defer(() => {})).toThrow(ScopeDisposedError)
  })

  it('closes its scope as soon as the work returns a plain value or throws', async () => {
    const contexts: AttemptContext[] = []
    const returned = execute((context) => contexts.push(context))
    const threw = execute((context) => {
      contexts.push(context)
      throw unavailable
    })
    for (const { signal } of contexts) expect(signal.aborted).toBe(true)
    await expect(returned).resolves.toBe(1)
    await expect(threw).rejects.toBe(unavailable)
  })

  it('keeps one signal and reason after a limited attempt finishes', async () => {
    let context: AttemptContext | undefined
    let during: AbortSignal | undefined
    await timeout('1s').execute(async (received: AttemptContext) => {
      context = received
      during = received.signal
      await Promise.resolve()
    })
    const { signal } = context ?? expect.unreachable()
    expect(signal).toBe(during)
    expect(ScopeDisposedError.is(signal.reason)).toBe(true)
  })

  it('keeps the deadline of an attempt that outlived it', async () => {
    const finished = Promise.withResolvers<AttemptContext>()
    let called = false
    const work = async (context: AttemptContext) => {
      called = true
      await systemTimeSource.sleep(Duration.milliseconds(400))
      finished.resolve(context)
    }
    await expect(timeout('200ms').execute(work)).rejects.toThrow('deadline')
    // A deadline that passes first rejects the same way, and nothing would resolve `finished`.
    if (!called) throw new Error('The deadline passed before the work was called')
    const { deadline, signal } = await finished.promise
    expect(deadline.isUnlimited).toBe(false)
    expect(DeadlineExceededError.is(signal.reason)).toBe(true)
    expect((await finished.promise).deadline.isUnlimited).toBe(false)
  })

  it('keeps the deadline of an attempt that finished in time', async () => {
    let context: AttemptContext | undefined
    await timeout('1s').execute(async (received: AttemptContext) => {
      await Promise.resolve()
      context = received
    })
    await systemTimeSource.sleep(Duration.milliseconds(1))
    const finished = context ?? expect.unreachable()
    expect(ScopeDisposedError.is(finished.signal.reason)).toBe(true)
    expect(finished.deadline.isUnlimited).toBe(false)
  })

  it('cleans up each attempt before the next begins', async () => {
    const log: string[] = []
    const work = failing(3, (context, call) => {
      log.push(`call ${call}`)
      if (call > 1) context.defer(() => void log.push(`clean ${call}`))
    })
    await retry({ schedule: fixed('1ms') }).execute(work, { semantics })
    await systemTimeSource.sleep(Duration.milliseconds(1))
    expect(log).toEqual(['call 1', 'call 2', 'clean 2', 'call 3', 'clean 3'])
  })
})

describe('repetition without an observer', () => {
  it('never repeats work that is not safe to repeat', async () => {
    let calls = 0
    const work = () => {
      calls++
      return Promise.reject(unavailable)
    }
    const policy = retry({ schedule: immediate() })
    await expect(policy.execute(work, { semantics: nonIdempotent() })).rejects.toBe(unavailable)
    expect(calls).toBe(1)
    await expect(policy.execute(work, { semantics: idempotent() })).rejects.toBe(unavailable)
    expect(calls).toBe(4)
  })

  it('gives an inner retry all of its calls each time an outer one enters it', async () => {
    let calls = 0
    const work = () => {
      calls++
      return Promise.reject(unavailable)
    }
    const inner = retry({ schedule: immediate(), maxAttempts: 4 })
    const outer = retry({ schedule: immediate(), maxAttempts: 3 })
    await expect(compose(outer, inner).execute(work, { semantics })).rejects.toBe(unavailable)
    expect(calls).toBe(12)
  })

  it('reports an error in the schedule instead of the failure', async () => {
    const broken = new Error('broken schedule')
    const schedule = fixed('1ms').mapDelay(() => {
      throw broken
    })
    const work = () => Promise.reject(unavailable)
    await expect(retry({ schedule }).execute(work, { semantics })).rejects.toBe(broken)
  })

  it('answers with the first policy that can, from the inside out', async () => {
    const work = () => Promise.reject(unavailable)
    const inner = retry({ schedule: immediate(), maxAttempts: 2 })
    const options = { semantics }
    await expect(compose(fallback('outer'), inner).execute(work, options)).resolves.toBe('outer')
    await expect(compose(inner, fallback('inner')).execute(work, options)).resolves.toBe('inner')
    await expect(
      compose(fallback('outer'), fallback('inner')).execute(work, options),
    ).resolves.toBe('inner')
    const provider = () => 'supplied'
    await expect(fallbackValue(provider).execute(work)).resolves.toBe(provider)
    await expect(fallbackValue(Promise.resolve('awaited')).execute(work)).resolves.toBe('awaited')
  })

  it('limits each attempt again after the last one timed out', async () => {
    const signals: AbortSignal[] = []
    const policy = compose(retry({ schedule: immediate(), maxAttempts: 2 }), timeout('100ms'))
    const work = ({ signal }: AttemptContext) =>
      new Promise((_, reject) => {
        signals.push(signal)
        signal.addEventListener('abort', () => reject(signal.reason))
      })
    await expect(policy.execute(work, { semantics })).rejects.toThrow('deadline')
    expect(signals).toHaveLength(2)
    expect(signals.every(({ aborted }) => aborted)).toBe(true)
  })
})

describe('a reaction', () => {
  const work = () => Promise.reject(unavailable)

  it('passes the result of the work on unless it responds', async () => {
    const policy = defineReaction({ name: 'none' })
    await expect(compose(policy).execute(() => 'value')).resolves.toBe('value')
    await expect(compose(policy).execute(work)).rejects.toBe(unavailable)
  })

  it('can answer from the outcome alone or respond with a call', async () => {
    const domain = new Error('domain')
    let responses = 0
    const policy = defineReaction<string>({
      name: 'translate',
      suppliesValue: true,
      isPrivate: true,
      answer: (outcome) => (outcome.kind === 'success' ? outcome : undefined),
      respond(outcome, { next }) {
        responses++
        return outcome.kind === 'failure' && outcome.error === domain
          ? success('translated')
          : next().then(() => failure(domain))
      },
    })
    await expect(compose(policy).execute(() => 'value')).resolves.toBe('value')
    expect(responses).toBe(0)
    await expect(compose(policy, policy).execute(work, { semantics })).resolves.toBe('translated')
    expect(responses).toBe(2)
  })

  it('does the same through wrap', async () => {
    const reaction = defineReaction<string>({
      name: 'supply',
      suppliesValue: true,
      respond: (outcome) => (outcome.kind === 'failure' ? success('supplied') : outcome),
    })
    const policy = definePolicy({ ...reaction, suppliesValue: true })
    await expect(compose(policy).execute(work)).resolves.toBe('supplied')
  })

  it('takes over the calls that the kernel made for it', async () => {
    const outcomes: ClassifiedOutcome<unknown>[] = []
    let calls = 1
    const repetition: Repetition = {
      get calls() {
        return calls
      },
      next(outcome) {
        outcomes.push(outcome)
        return calls < 3 ? Duration.zero : undefined
      },
      advance() {
        calls++
        return undefined
      },
    }
    const handedOver: (number | undefined)[] = []
    const policy = defineReaction({
      name: 'counting',
      isPrivate: true,
      repeat: () => repetition,
      respond(outcome, call) {
        handedOver.push(call.repetition?.calls)
        return outcome
      },
    })
    await expect(compose(policy).execute(work, { semantics })).rejects.toBe(unavailable)
    expect(handedOver).toEqual([3])
    expect(outcomes).toHaveLength(3)
    expect(outcomes[0]).toMatchObject({
      kind: 'failure',
      classification: { retryability: 'unknown' },
    })
  })

  it('repeats only a failure that it left undecided', async () => {
    let calls = 0
    const policy = defineReaction({
      name: 'decided',
      isPrivate: true,
      answer: (outcome) => outcome,
      repeat: () => ({
        get calls() {
          return calls
        },
        next: () => (calls < 3 ? Duration.zero : undefined),
        advance: () => undefined,
      }),
      respond: (outcome) => outcome,
    })
    const count = () => {
      calls++
      return Promise.reject(unavailable)
    }
    const outer = fallbackValue(Promise.resolve('supplied'))
    const pipeline = compose(outer, policy)
    await expect(pipeline.execute(count, { semantics })).resolves.toBe('supplied')
    expect(calls).toBe(1)
  })

  it('cancels a call that it left running behind a limit', async () => {
    const reasons: unknown[] = []
    const twice = defineReaction({
      name: 'twice',
      isPrivate: true,
      respond(outcome, { next }) {
        void next()
        return outcome
      },
    })
    let calls = 0
    const run = (context: AttemptContext) => {
      if (++calls === 1) return 'value'
      context.onCancel((reason) => void reasons.push(reason))
      return systemTimeSource.sleep(Duration.milliseconds(20)).then(() => 'late')
    }
    const pipeline = compose(twice, timeout('10s'))
    await expect(pipeline.execute(run, { semantics })).resolves.toBe('value')
    await systemTimeSource.sleep(Duration.milliseconds(1))
    expect(reasons).toHaveLength(1)
    expect(CancellationError.is(reasons[0])).toBe(true)
  })

  it('gives way to the wrap of a policy copied from it', async () => {
    const entered: string[] = []
    for (const policy of [timeout('1s'), retry({ schedule: immediate() })]) {
      await expect(
        compose(definePolicyCopy(policy, () => entered.push(policy.name))).execute(() => 'value', {
          semantics,
        }),
      ).resolves.toBe('value')
    }
    expect(entered).toEqual(['timeout', 'retry'])
  })

  it('still runs for a copy that kept its wrap, once registered', async () => {
    let responses = 0
    const policy = defineReaction({
      name: 'answering',
      isPrivate: true,
      answer: (outcome) => outcome,
      respond(outcome) {
        responses++
        return outcome
      },
    })
    const copy = withReactionOf({ ...policy }, { original: policy })
    await expect(compose(copy).execute(() => 'value')).resolves.toBe('value')
    expect(responses).toBe(0)
    await expect(compose({ ...policy }).execute(() => 'value')).resolves.toBe('value')
    expect(responses).toBe(1)
  })

  it('fails with an error from any of its functions', async () => {
    const broken = new Error('broken')
    const fail = () => {
      throw broken
    }
    for (const definition of [
      { begin: fail },
      { respond: fail },
      { answer: fail, respond: fail },
    ]) {
      const policy = defineReaction({ name: 'broken', isPrivate: true, ...definition })
      await expect(compose(policy).execute(work)).rejects.toBe(broken)
    }
  })

  it('gets a new entry time when it is entered again before any attempt', async () => {
    const entries: MonotonicInstant[] = []
    const expired = defineReaction({
      name: 'expired',
      isPrivate: true,
      begin(call) {
        const start = call.enteredAt()
        entries.push(start)
        const { time: clock } = call.runtime
        return { deadline: Deadline.from({ start, budget: Duration.zero, clock }) }
      },
    })
    const twice = defineReaction({
      name: 'twice',
      isPrivate: true,
      async respond(_, { next, runtime }) {
        await runtime.time.sleep(Duration.milliseconds(20))
        return next()
      },
    })
    // The kernel reads the start of an operation only if its work could ask for it.
    const unreachable = ({ attempt }: AttemptContext) => expect.unreachable(String(attempt.number))
    await expect(compose(twice, expired).executeOutcome(unreachable)).resolves.toMatchObject({
      kind: 'timeout',
    })
    const [first, second] = entries
    if (!first || !second) expect.unreachable()
    expect(second.since(first).nanoseconds).toBeGreaterThanOrEqual(20_000_000n)
  })

  it('knows when it was entered', async () => {
    const policy = defineReaction({
      name: 'budget',
      isPrivate: true,
      begin: (call) => ({
        deadline: Deadline.from({
          start: call.enteredAt(),
          budget: Duration.zero,
          clock: call.runtime.time,
        }),
      }),
    })
    await expect(compose(policy).executeOutcome(work)).resolves.toMatchObject({ kind: 'timeout' })
  })
})
