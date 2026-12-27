import { describe, expect, it } from '@fixture/test-runner'
import {
  AttributeKey,
  compose,
  definePolicy,
  defineTransform,
  operation,
  readOnly,
  success,
  type ExecutionDiagnostic,
  type Pipeline,
  type Policy,
} from '@resilience/execution'
import { createRecordingObserver, type RecordingObserver } from '@resilience/execution/testing'
import { Deadline, Duration } from '@resilience/time'
import { createVirtualClock } from '@resilience/time/testing'
import { fallback, timeout, when } from '../src/index.js'

const second = Duration.seconds(1)
const passing = (name: string): Policy => definePolicy({ name, wrap: (_context, next) => next() })
const failed = new Error('unavailable')
const fail = (): never => {
  throw failed
}
/** Calls the rest of the pipeline until it succeeds, at most three times. */
const retrying = definePolicy({
  name: 'retrying',
  requiresSemantics: true,
  async wrap(_context, next) {
    let outcome = await next()
    for (let calls = 1; calls < 3 && outcome.kind !== 'success'; calls++) outcome = await next()
    return outcome
  },
})
const length = defineTransform<string, number>({
  name: 'length',
  async wrap(_context, next) {
    const outcome = await next()
    return outcome.kind === 'success' ? success(outcome.value.length) : outcome
  },
})

const entered = ({ events }: RecordingObserver): string[] =>
  events.flatMap((event) => (event.type === 'policy.entered' ? [event.policyName] : []))
const selections = ({ events }: RecordingObserver): unknown[] =>
  events.flatMap((event) =>
    event.type === 'policy.custom.conditional.selected' ? [event.payload] : [],
  )

describe('choosing a branch', () => {
  it('runs only the branch that the predicate selects', async () => {
    const pipeline = when(({ operation: { name } }) => name === 'export', {
      use: compose(passing('patient'), passing('slow')),
      otherwise: passing('quick'),
    })
    for (const [name, policies, branch] of [
      ['export', ['conditional', 'patient', 'slow'], 'use'],
      ['read', ['conditional', 'quick'], 'otherwise'],
    ] as const) {
      const recorder = createRecordingObserver()
      expect(await pipeline.execute(() => 'value', { name, observers: [recorder] })).toBe('value')
      expect(entered(recorder)).toEqual(policies)
      expect(selections(recorder)).toEqual([{ branch }])
    }
  })

  it('passes through unchanged without an alternative', async () => {
    const recorder = createRecordingObserver()
    const pipeline = when(() => false, { use: fallback('cached') })
    const outcome = await pipeline.executeOutcome(fail, { observers: [recorder] })
    expect(outcome).toMatchObject({ kind: 'failure', error: failed, failureSource: 'application' })
    expect(entered(recorder)).toEqual(['conditional'])
    expect(selections(recorder)).toEqual([{ branch: 'none' }])
  })

  it('chooses again on each invocation, evaluating the predicate once', async () => {
    const recorder = createRecordingObserver()
    let evaluations = 0
    const pipeline = compose(
      retrying,
      when(() => ++evaluations === 2, {
        use: passing('second time'),
        otherwise: passing('other times'),
      }),
    )
    const numbers: number[] = []
    const work = operation(({ attempt }) => {
      numbers.push(attempt.number)
      return fail()
    }, readOnly())
    await pipeline.executeOutcome(work, { observers: [recorder] })
    expect(evaluations).toBe(3)
    expect(numbers).toEqual([1, 2, 3])
    expect(selections(recorder)).toEqual([
      { branch: 'otherwise' },
      { branch: 'use' },
      { branch: 'otherwise' },
    ])
  })

  it('reads the attributes that apply where it is placed', async () => {
    const tier = new AttributeKey<string>('tier')
    const upgrading = definePolicy({
      name: 'upgrading',
      wrap: (context, next) => next(context.withAttribute(tier, 'paid')),
    })
    const conditional = when(({ attributes }) => attributes.get(tier) === 'paid', { use: length })
    expect(await compose(upgrading, conditional).execute(() => 'four')).toBe(4)
    expect(await conditional.execute(() => 'four')).toBe('four')
  })
})

describe('the predicate', () => {
  it('awaits a promise or a foreign thenable and uses a plain value at once', async () => {
    const thenable = {
      // oxlint-disable-next-line unicorn/no-thenable -- The predicate returns a foreign thenable.
      then(resolve: (value: boolean) => void) {
        resolve(false)
      },
    }
    const order: string[] = []
    const run = async (label: string, predicate: () => boolean | PromiseLike<boolean>) => {
      const result = await when(predicate, {
        use: fallback('used'),
        otherwise: fallback('other'),
      }).execute(() => {
        order.push(label)
        return fail()
      })
      return result
    }
    const results = [
      run('thenable', () => thenable as PromiseLike<boolean>),
      run('promise', () => Promise.resolve(true)),
      run('plain', () => true),
    ]
    expect(await Promise.all(results)).toEqual(['other', 'used', 'used'])
    expect(order[0]).toBe('plain')
  })

  it('is a policy exception if it throws, and nothing downstream runs', async () => {
    const diagnostics: ExecutionDiagnostic['type'][] = []
    let calls = 0
    for (const predicate of [fail, () => Promise.reject(failed)]) {
      const pipeline = compose(fallback('cached'), when(predicate, { use: passing('branch') }))
      const outcome = await pipeline.executeOutcome(() => ++calls, {
        onDiagnostic: ({ type }) => diagnostics.push(type),
      })
      expect(outcome).toMatchObject({
        kind: 'failure',
        failureSource: 'policy-exception',
        error: failed,
        policy: { name: 'conditional' },
      })
    }
    expect(calls).toBe(0)
    expect(diagnostics).toEqual(['policy.failed', 'policy.failed'])
  })

  it('stops being awaited at cancellation or a deadline, selecting nothing', async () => {
    const reason = { stop: true }
    for (const interruption of ['cancelled', 'timeout'] as const) {
      const time = createVirtualClock()
      const recorder = createRecordingObserver()
      let calls = 0
      const slow = when(
        async ({ runtime }) => {
          await runtime.time.sleep(Duration.seconds(3))
          return true
        },
        { use: passing('branch') },
      )
      const handle = compose(timeout('2s'), slow).start(() => ++calls, {
        runtime: { time },
        observers: [recorder],
      })
      await time.advanceByAsync(second)
      if (interruption === 'cancelled') handle.cancel(reason)
      await time.advanceByAsync(second)
      const outcome = await handle.outcome
      expect(outcome.kind).toBe(interruption)
      if (outcome.kind === 'cancelled') expect(outcome.error).toBe(reason)
      await time.advanceByAsync(second)
      await handle.quiescence
      expect(calls).toBe(0)
      expect(selections(recorder)).toEqual([])
      expect(entered(recorder)).toEqual(['timeout', 'conditional'])
    }
  })

  it('selects nothing if it cancels the operation itself', async () => {
    const controller = new AbortController()
    const recorder = createRecordingObserver()
    const outcome = await when(
      () => {
        controller.abort(failed)
        return true
      },
      { use: passing('branch') },
    ).executeOutcome(() => 1, {
      signal: controller.signal,
      observers: [recorder],
    })
    expect(outcome).toMatchObject({ kind: 'cancelled', error: failed })
    expect(selections(recorder)).toEqual([])
  })
})

describe('the selected branch', () => {
  it('behaves as if it were composed in place', async () => {
    const events = async (pipeline: (branch: Pipeline) => Pipeline) => {
      const time = createVirtualClock()
      const recorder = createRecordingObserver()
      const branch = compose(timeout('1s', { instance: 'branch' }), passing('innermost'))
      const handle = pipeline(branch).start(() => time.sleep(Duration.seconds(3)), {
        runtime: { time },
        observers: [recorder],
      })
      await time.advanceByAsync(Duration.seconds(3))
      await handle.quiescence
      return recorder.events
        .filter(
          (event) =>
            !('policyName' in event && event.policyName === 'conditional') &&
            !event.type.startsWith('policy.custom.'),
        )
        .map((event) => [
          event.type,
          event.at.nanoseconds,
          'policyName' in event ? event.policyName : undefined,
          'policyInstance' in event ? event.policyInstance : undefined,
          'outcome' in event ? event.outcome : undefined,
        ])
    }
    const composed = await events((branch) => compose(timeout('2s'), branch, passing('inner')))
    expect(composed.length).toBeGreaterThan(8)
    expect(
      await events((branch) =>
        compose(
          timeout('2s'),
          when(() => true, { use: branch }),
          passing('inner'),
        ),
      ),
    ).toEqual(composed)
  })

  it('counts its attempts with the rest of the operation', async () => {
    const numbers: [number, string][] = []
    const pipeline = compose(
      retrying,
      when(() => true, { use: retrying }),
    )
    await pipeline.executeOutcome(
      ({ attempt }) => {
        numbers.push([attempt.number, attempt.type])
        return fail()
      },
      { semantics: readOnly() },
    )
    expect(numbers.map(([number]) => number)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9])
    expect(numbers.map(([, type]) => type)).toEqual([
      'initial',
      ...Array.from({ length: 8 }, () => 'retry'),
    ])
  })

  it('cannot outlive an inherited deadline', async () => {
    const time = createVirtualClock()
    const pipeline = when(() => true, { use: timeout('5s') })
    const result = pipeline.executeOutcome(() => time.sleep(Duration.seconds(9)), {
      runtime: { time },
      deadline: Deadline.after(second, time),
    })
    await time.advanceByAsync(second)
    expect((await result).kind).toBe('timeout')
    await time.advanceByAsync(Duration.seconds(8))
  })

  it('releases its resources in order before the operation is quiescent', async () => {
    const released: string[] = []
    const holding = (name: string) =>
      definePolicy({
        name,
        wrap(context, next) {
          context.defer(() => void released.push(name))
          return next()
        },
      })
    const handle = compose(
      holding('outer'),
      when(() => true, {
        use: compose(holding('first'), holding('second')),
        otherwise: holding('unselected'),
      }),
    ).start(() => 'value')
    await handle.quiescence
    expect(released).toEqual(['second', 'first', 'outer'])
  })

  it('transforms the value, while the other branch supplies its own', async () => {
    const pipeline = when(({ operation: { name } }) => name === 'measure', {
      use: length,
      otherwise: fallback(null),
    })
    expect(await pipeline.execute(() => 'four', { name: 'measure' })).toBe(4)
    expect(await pipeline.execute(() => 'four')).toBe('four')
    expect(
      await pipeline.execute((): string => {
        throw failed
      }),
    ).toBe(null)
  })

  it('can itself be conditional', async () => {
    const recorder = createRecordingObserver()
    const nested = when(() => true, {
      use: when(() => false, { use: passing('unselected'), otherwise: passing('selected') }),
    })
    await nested.execute(() => 1, { observers: [recorder] })
    expect(entered(recorder)).toEqual(['conditional', 'conditional', 'selected'])
  })
})

describe('concurrent operations that share the policy', () => {
  it('choose independently', async () => {
    const time = createVirtualClock()
    const pipeline = when(
      async ({ operation: { name }, runtime }) => {
        await runtime.time.sleep(second)
        return name === 'short'
      },
      { use: timeout('1s'), otherwise: timeout('3s') },
    )
    const outcomes = ['short', 'long', 'short', 'long'].map((name) =>
      pipeline.executeOutcome(() => time.sleep(Duration.seconds(2)), { name, runtime: { time } }),
    )
    await time.advanceByAsync(Duration.seconds(3))
    expect((await Promise.all(outcomes)).map(({ kind }) => kind)).toEqual([
      'timeout',
      'success',
      'timeout',
      'success',
    ])
    expect(time.pendingTimerCount).toBe(0)
  })
})

describe('what the branches bring to the pipeline', () => {
  it('requires semantics if either branch does, before anything runs', async () => {
    let evaluations = 0
    const never = () => ++evaluations === 0
    const pipelines = [
      when(never, { use: retrying }),
      when(never, { use: passing('plain'), otherwise: compose(retrying) }),
      compose(when(never, { use: when(never, { use: retrying }) })),
    ]
    for (const pipeline of pipelines) {
      // Hides the requirement, as an untyped caller would.
      const undeclared = pipeline as unknown as Pipeline
      const outcome = await undeclared.execute(() => 1).catch((error: unknown) => error)
      expect(outcome instanceof TypeError).toBe(true)
      expect(evaluations).toBe(0)
    }
    for (const pipeline of pipelines) {
      expect(await pipeline.execute(() => 1, { semantics: readOnly() })).toBe(1)
    }
    expect(evaluations).toBe(3)
  })

  it('attaches the observers of both branches to the whole operation', async () => {
    const useObserver = createRecordingObserver()
    const otherwiseObserver = createRecordingObserver()
    const pipeline = when(() => true, {
      use: compose(passing('used')).observe(useObserver),
      otherwise: compose(passing('other')).observe(otherwiseObserver),
    })
    await compose(pipeline).execute(() => 1)
    expect(useObserver.events[0]?.type).toBe('operation.started')
    expect(entered(useObserver)).toEqual(['conditional', 'used'])
    expect(otherwiseObserver.events).toEqual(useObserver.events)
  })

  it('sends each event once to an observer that both branches share', async () => {
    const shared = createRecordingObserver()
    const pipeline = when(() => true, {
      use: compose(passing('used')).observe(shared),
      otherwise: compose(passing('other')).observe(shared),
    })
    await pipeline.execute(() => 1)
    expect(entered(shared)).toEqual(['conditional', 'used'])
  })

  it('withholds a late success from an outer policy if a branch could have changed it', async () => {
    for (const [branch, expected] of [
      [fallback('cached'), undefined],
      [passing('plain'), 'success'],
    ] as const) {
      const time = createVirtualClock()
      const seen: (string | undefined)[] = []
      const waiting = definePolicy({
        name: 'waiting',
        async wrap({ runtime }, next) {
          const outcome = await next({ deadline: Deadline.after(second, runtime.time) })
          seen.push((await next.waitForOutstanding())?.kind)
          return outcome
        },
      })
      const conditional = when(() => true, { use: branch })
      const result = compose(waiting, conditional).executeOutcome(
        () => time.sleep(Duration.seconds(2)),
        { runtime: { time } },
      )
      await time.advanceByAsync(Duration.seconds(2))
      expect((await result).kind).toBe('timeout')
      expect(seen).toEqual([expected])
    }
  })
})

describe('construction', () => {
  it('returns an immutable pipeline and labels its policy', async () => {
    const recorder = createRecordingObserver()
    const pipeline = when(() => false, { use: passing('branch'), instance: 'by-tier' })
    expect(Object.isFrozen(pipeline)).toBe(true)
    expect(Object.isFrozen(pipeline.policies[0])).toBe(true)
    await pipeline.execute(() => 1, { observers: [recorder] })
    expect(recorder.events[1]).toMatchObject({
      policyName: 'conditional',
      policyInstance: 'by-tier',
    })
  })

  it('rejects invalid arguments', () => {
    const invalid: unknown = 1
    const branch = passing('branch')
    expect(() => when(invalid as () => boolean, { use: branch })).toThrow(TypeError)
    for (const value of [undefined, null, 1, 'wrap', {}, () => branch] as unknown[]) {
      expect(() => when(() => true, { use: value as Policy })).toThrow(TypeError)
      if (value !== undefined)
        expect(() => when(() => true, { use: branch, otherwise: value as Policy })).toThrow(
          TypeError,
        )
    }
    expect(() => when(() => true, { use: branch, instance: invalid as string })).toThrow(TypeError)
  })
})
