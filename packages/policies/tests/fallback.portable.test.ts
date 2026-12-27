import { describe, expect, it } from '@fixture/test-runner'
import {
  compose,
  definePolicy,
  execute,
  failure,
  rejected,
  RejectionError,
  UnsafeRepetitionError,
  type ClassifiedOutcome,
  type ExecutionDiagnostic,
  type Policy,
} from '@resiliencejs/execution'
import { createRecordingObserver, type RecordingObserver } from '@resiliencejs/execution/testing'
import { Deadline, Duration } from '@resiliencejs/time'
import { createVirtualClock, type VirtualClock } from '@resiliencejs/time/testing'
import { fallback, fallbackValue } from '../src/index.js'

const failed = new Error('unavailable')
const fail = (): number => {
  throw failed
}

function runtimeOf(time: VirtualClock) {
  return { time, random: { next: () => 0 }, generateId: () => Symbol('id') }
}

/** Gives each downstream call its own time limit. */
const limited = (milliseconds: number): Policy =>
  definePolicy({
    name: 'limited',
    wrap: ({ runtime }, next) =>
      next({ deadline: Deadline.after(Duration.milliseconds(milliseconds), runtime.time) }),
  })

const supplying = (outcome: ReturnType<typeof failure> | ReturnType<typeof rejected>): Policy =>
  definePolicy({ name: 'supplying', wrap: () => Promise.resolve(outcome) })

const decisions = ({ events }: RecordingObserver): [string, unknown][] =>
  events.flatMap((event) =>
    event.type.startsWith('policy.custom.') && 'payload' in event
      ? [[event.type, event.payload]]
      : [],
  )

describe('supplying a value', () => {
  it('recovers with a constant, directly or composed', async () => {
    const cached = fallback('cached')
    expect(await cached.execute(fail)).toBe('cached')
    expect(await cached.start(fail).outcome).toMatchObject({ kind: 'success', value: 'cached' })
    expect(await compose(compose(), cached).execute(fail)).toBe('cached')
    expect(await fallback(undefined).execute(fail)).toBe(undefined)
  })

  it('passes the outcome and context to a synchronous or asynchronous provider', async () => {
    const seen: ClassifiedOutcome<unknown>[] = []
    const sync = fallback((outcome, { operation }) => {
      seen.push(outcome)
      return operation.name
    })
    expect(await sync.execute(fail, { name: 'read-quota' })).toBe('read-quota')
    const later = fallback(async (outcome) => {
      seen.push(outcome)
      await Promise.resolve()
      return 'later'
    })
    expect(await later.execute(fail)).toBe('later')
    expect(seen.length).toBe(2)
    for (const outcome of seen) {
      expect(outcome).toMatchObject({
        kind: 'failure',
        error: failed,
        classification: { retryability: 'unknown' },
      })
    }
  })

  it('supplies a function as a value without calling it', async () => {
    let calls = 0
    const value = () => ++calls
    expect(await fallbackValue(value).execute(fail)).toBe(value)
    expect(await fallback(() => value).execute(fail)).toBe(value)
    expect(calls).toBe(0)
  })

  it('identifies the policy that supplied the value', async () => {
    const outcome = await fallback('cached', { instance: 'quota' }).executeOutcome(fail)
    expect(outcome.policy).toMatchObject({ name: 'fallback', instance: 'quota' })
    expect(outcome.classification.completionCertainty).toBe('unknown')
  })

  it('rejects invalid options at construction', () => {
    const instance: unknown = 1
    expect(() => fallback('cached', { instance: instance as string })).toThrow(TypeError)
    const when: unknown = 'always'
    expect(() => fallback('cached', { when: when as () => boolean })).toThrow(TypeError)
  })
})

describe('choosing outcomes to recover', () => {
  it('recovers intentional policy failures and ordinary rejections', async () => {
    for (const outcome of [failure(failed), rejected(new RejectionError('full'))]) {
      expect(await compose(fallback('cached'), supplying(outcome)).execute(() => 1)).toBe('cached')
    }
  })

  it('recovers a downstream timeout with the time left on the operation', async () => {
    const time = createVirtualClock()
    const remaining: unknown[] = []
    const provider = fallback((outcome, { deadline }) => {
      remaining.push(outcome.kind, deadline.remaining()?.toString())
      return 'cached'
    })
    const result = compose(provider, limited(10)).execute(() => new Promise<number>(() => {}), {
      runtime: runtimeOf(time),
      deadline: Deadline.after(Duration.milliseconds(50), time),
    })
    await time.advanceByAsync(Duration.milliseconds(10))
    expect(await result).toBe('cached')
    expect(remaining).toEqual(['timeout', Duration.milliseconds(40).toString()])
  })

  it('passes through success, including one classified as a failure', async () => {
    const outcome = await fallback('cached').executeOutcome(() => 503, {
      classifiers: [() => ({ failureCategory: 'overload' })],
    })
    expect(outcome).toMatchObject({ kind: 'success', value: 503 })
    expect(outcome.policy).toBe(undefined)
  })

  it('passes through a refusal to repeat unsafely', async () => {
    const twice = definePolicy({
      name: 'twice',
      async wrap(_context, next) {
        await next()
        return next()
      },
    })
    const outcome = await compose(fallback('cached'), twice).executeOutcome(fail)
    expect(outcome.kind === 'rejected' && UnsafeRepetitionError.is(outcome.error)).toBe(true)
  })

  it('passes through an unexpected policy exception', async () => {
    const broken = definePolicy({
      name: 'broken',
      wrap() {
        throw failed
      },
    })
    const outcome = await compose(fallback('cached'), broken).executeOutcome(() => 1)
    expect(outcome).toMatchObject({
      kind: 'failure',
      failureSource: 'policy-exception',
      error: failed,
    })
  })

  it('passes through a cancelled call while the operation continues', async () => {
    const controller = new AbortController()
    const cancelling = definePolicy({
      name: 'cancelling',
      wrap: (_context, next) => next({ signal: controller.signal }),
    })
    const result = compose(fallback('cached'), cancelling).executeOutcome(
      () => new Promise<number>(() => {}),
    )
    controller.abort('superseded')
    expect(await result).toMatchObject({ kind: 'cancelled', error: 'superseded' })
  })

  it('replaces the default decision with a predicate over any outcome', async () => {
    const overloaded = fallback('cached', {
      when: (outcome) => outcome.kind === 'success' && outcome.value === 503,
    })
    expect(await overloaded.execute(() => 503)).toBe('cached')
    expect(await overloaded.execute(() => 200)).toBe(200)
    expect(await overloaded.execute(fail).catch((error: unknown) => error)).toBe(failed)
    const asynchronous = fallback('cached', {
      when: ({ classification }) => Promise.resolve(classification.failureCategory === 'overload'),
    })
    const classifiers = [() => ({ failureCategory: 'overload' })]
    expect(await asynchronous.execute(fail, { classifiers })).toBe('cached')
    expect(await asynchronous.execute(() => 1)).toBe(1)
  })
})

/* oxlint-disable unicorn/no-thenable -- Exercise promise assimilation of callback results. */
describe('evaluating callbacks', () => {
  it('uses ordinary results immediately and awaits promises and foreign thenables', async () => {
    type Wrap = <T>(value: T) => T | PromiseLike<T>
    async function trace(wrapResult: Wrap): Promise<string[]> {
      const log: string[] = []
      const policy = fallback(
        () => {
          log.push('provider')
          return 'cached'
        },
        {
          when() {
            void Promise.resolve().then(() => log.push('microtask'))
            return wrapResult(true)
          },
        },
      )
      expect(await policy.execute(fail)).toBe('cached')
      return log
    }
    expect(await trace((value) => value)).toEqual(['provider', 'microtask'])
    expect(await trace((value) => Promise.resolve(value))).toEqual(['microtask', 'provider'])
    let reads = 0
    const foreign = <T>(value: T): PromiseLike<T> => ({
      get then() {
        reads += 1
        return Promise.resolve(value).then.bind(Promise.resolve(value))
      },
    })
    expect(await trace(foreign)).toEqual(['microtask', 'provider'])
    expect(reads).toBe(1)
    expect(await fallback(() => foreign('foreign')).execute(fail)).toBe('foreign')
  })

  it('supplies an ordinary provider result without an extra microtask', async () => {
    async function trace(provider: () => string | Promise<string>): Promise<string[]> {
      const log: string[] = []
      const policy = fallback(() => {
        void Promise.resolve().then(() => log.push('microtask'))
        return provider()
      })
      await policy.execute(fail, {
        observers: [
          {
            types: ['policy.custom.fallback.succeeded'],
            onEvent: () => {
              log.push('succeeded')
            },
          },
        ],
      })
      return log
    }
    expect(await trace(() => 'cached')).toEqual(['succeeded', 'microtask'])
    expect(await trace(() => Promise.resolve('cached'))).toEqual(['microtask', 'succeeded'])
  })

  it('preserves the error of a provider that throws or rejects', async () => {
    const broken = new Error('cache is empty')
    const providers = [
      () => {
        throw broken
      },
      () => Promise.reject(broken),
    ]
    for (const provider of providers) {
      const diagnostics: ExecutionDiagnostic[] = []
      const outcome = await fallback(provider).executeOutcome(fail, {
        onDiagnostic: (diagnostic) => diagnostics.push(diagnostic),
      })
      expect(outcome).toMatchObject({ kind: 'failure', failureSource: 'policy' })
      expect(outcome.kind === 'failure' && outcome.error).toBe(broken)
      expect(diagnostics).toEqual([])
      expect(await compose(fallback('last resort'), fallback(provider)).execute(fail)).toBe(
        'last resort',
      )
    }
  })

  it('reports a predicate that throws as a policy exception', async () => {
    const broken = new Error('bad predicate')
    const policy = fallback('cached', {
      when: () => {
        throw broken
      },
    })
    const outcome = await compose(fallback('outer'), policy).executeOutcome(fail)
    expect(outcome).toMatchObject({ failureSource: 'policy-exception', error: broken })
  })
})

/* oxlint-enable unicorn/no-thenable */

describe('enclosing constraints', () => {
  it('never consults callbacks once the operation is cancelled or out of time', async () => {
    const calls: string[] = []
    const policy = fallback(() => calls.push('provider'), {
      when: () => {
        calls.push('when')
        return true
      },
    })
    const time = createVirtualClock()
    const never = () => new Promise<number>(() => {})
    const cancelled = policy.start(never, { runtime: runtimeOf(time) })
    cancelled.cancel('changed my mind')
    expect(await cancelled.outcome).toMatchObject({ kind: 'cancelled', error: 'changed my mind' })
    const expired = policy.executeOutcome(never, {
      runtime: runtimeOf(time),
      deadline: Deadline.after(Duration.milliseconds(5), time),
    })
    await time.advanceByAsync(Duration.milliseconds(5))
    expect((await expired).kind).toBe('timeout')
    expect(calls).toEqual([])
  })

  it('interrupts a pending predicate or provider and tracks it until it finishes', async () => {
    for (const pendingStage of ['when', 'provider']) {
      const pending = Promise.withResolvers<boolean>()
      const entered = Promise.withResolvers<void>()
      const evaluate = (stage: string) => () => {
        if (stage !== pendingStage) return true
        entered.resolve()
        return pending.promise
      }
      const observer = createRecordingObserver()
      const handle = fallback(evaluate('provider'), { when: evaluate('when') }).start(fail, {
        observers: [observer],
      })
      await entered.promise
      handle.cancel('stop')
      expect(await handle.outcome).toMatchObject({ kind: 'cancelled', error: 'stop' })
      const exit = observer.events.find(({ type }) => type === 'policy.exited')
      expect(exit).toMatchObject({ outcome: 'cancelled' })
      expect(decisions(observer).map(([type]) => type)).toEqual(
        pendingStage === 'when' ? [] : ['policy.custom.fallback.selected'],
      )
      let quiescent = false
      const quiescence = handle.quiescence.then(() => (quiescent = true))
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 0)
      })
      expect(quiescent).toBe(false)
      // A late rejection must neither surface as unhandled nor replace the outcome.
      pending.reject(new Error('too late'))
      expect(await quiescence).toBe(true)
    }
  })

  it('keeps resources until an interrupted callback has finished with them', async () => {
    const pending = Promise.withResolvers<string>()
    const registered = Promise.withResolvers<void>()
    const log: string[] = []
    const handle = fallback(async (_outcome, context) => {
      await Promise.resolve()
      context.defer(() => {
        log.push('released')
      })
      registered.resolve()
      const value = await pending.promise
      log.push('finished')
      return value
    }).start(fail)
    await registered.promise
    handle.cancel('stop')
    await handle.outcome
    pending.resolve('late')
    await handle.quiescence
    expect(log).toEqual(['finished', 'released'])
  })

  it('ends a pending callback at the limit of an enclosing policy', async () => {
    const time = createVirtualClock()
    const never = () => new Promise<never>(() => {})
    for (const policy of [fallback(never), fallback('cached', { when: never })]) {
      const result = compose(limited(10), policy).executeOutcome(fail, { runtime: runtimeOf(time) })
      await time.advanceByAsync(Duration.milliseconds(10))
      expect((await result).kind).toBe('timeout')
    }
  })

  it('ends an asynchronous provider at the enclosing deadline', async () => {
    const time = createVirtualClock()
    const slow = fallback((_outcome, { runtime }) =>
      runtime.time.sleep(Duration.milliseconds(100)).then(() => 'cached'),
    )
    const result = slow.executeOutcome(fail, {
      runtime: runtimeOf(time),
      deadline: Deadline.after(Duration.milliseconds(20), time),
    })
    await time.advanceByAsync(Duration.milliseconds(20))
    expect((await result).kind).toBe('timeout')
  })

  it('does not call the provider if an observer cancels on selection', async () => {
    let calls = 0
    const handle = fallback(() => ++calls).start(() => Promise.reject(failed), {
      observers: [
        {
          onEvent({ type }) {
            if (type === 'policy.custom.fallback.selected') handle.cancel('observed')
          },
        },
      ],
    })
    expect(await handle.outcome).toMatchObject({ kind: 'cancelled', error: 'observed' })
    expect(calls).toBe(0)
  })

  it('lets a provider start a child operation under the same limits', async () => {
    const started = Promise.withResolvers<void>()
    const reasons: unknown[] = []
    const replica = fallback((_outcome, context) =>
      execute(
        ({ signal, operation, deadline }) => {
          expect(deadline.remaining()?.toString()).toBe(Duration.seconds(1).toString())
          expect(operation.parentId).toBe(context.operation.id)
          signal.addEventListener('abort', () => reasons.push(signal.reason))
          started.resolve()
          return new Promise<string>((resolve) => {
            signal.addEventListener('abort', () => resolve('stopped'))
          })
        },
        { parent: context },
      ),
    )
    const time = createVirtualClock()
    const handle = replica.start(fail, {
      runtime: runtimeOf(time),
      deadline: Deadline.after(Duration.seconds(1), time),
    })
    await started.promise
    handle.cancel('stop')
    expect((await handle.outcome).kind).toBe('cancelled')
    await handle.quiescence
    expect(reasons).toEqual(['stop'])
  })
})

it('keeps simultaneous operations independent when reused', async () => {
  const shared = compose(fallback((_outcome, { operation }) => Promise.resolve(operation.name)))
  const work = ({ operation }: { operation: { name: string | undefined } }) =>
    operation.name === 'b' ? 'fresh' : fail()
  const results = await Promise.all(['a', 'b', 'c'].map((name) => shared.execute(work, { name })))
  expect(results).toEqual(['a', 'fresh', 'c'])
})

it('reports each decision without application data', async () => {
  const run = async (policy: ReturnType<typeof fallback>, work: () => unknown) => {
    const observer = createRecordingObserver()
    await policy.executeOutcome(work, { observers: [observer] })
    return decisions(observer)
  }
  const recovered = { recovered: 'failure' }
  expect(await run(fallback('cached'), fail)).toEqual([
    ['policy.custom.fallback.selected', recovered],
    ['policy.custom.fallback.succeeded', recovered],
  ])
  expect(
    await run(
      fallback(() => Promise.reject(new Error('empty'))),
      fail,
    ),
  ).toEqual([
    ['policy.custom.fallback.selected', recovered],
    ['policy.custom.fallback.failed', recovered],
  ])
  expect(await run(fallback('cached'), () => 1)).toEqual([])
})
