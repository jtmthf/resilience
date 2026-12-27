import { describe, expect, it } from '@fixture/test-runner'
import { Deadline, Duration } from '@resiliencejs/time'
import { createVirtualClock } from '@resiliencejs/time/testing'
import {
  compose,
  definePolicy,
  defineTransform,
  readOnly,
  success,
  type ExecutionDiagnostic,
  type Policy,
} from '../src/index.js'
import { createRecordingObserver } from '../src/testing.js'

const passing = (name: string): Policy => definePolicy({ name, wrap: (_context, next) => next() })

/** Always continues through the branch. */
const through = (branch: Policy): Policy =>
  definePolicy({ name: 'through', wrap: (_context, next) => next.through(branch) })

describe('continuing through a pipeline', () => {
  it('nests its policies between this one and the rest of the pipeline', async () => {
    const recorder = createRecordingObserver()
    const branch = compose(passing('first'), passing('second'))
    const selecting = definePolicy({
      name: 'selecting',
      wrap: (_context, next) => next.through(branch),
    })
    const pipeline = compose(passing('outer'), selecting, passing('inner'))
    expect(await pipeline.execute(({ attempt }) => attempt.number, { observers: [recorder] })).toBe(
      1,
    )
    const names = new Map<symbol | undefined, string>()
    const nesting: [string, string | undefined][] = []
    for (const event of recorder.events) {
      if (event.type === 'policy.entered') {
        names.set(event.policyId, event.policyName)
        nesting.push([event.policyName, names.get(event.parentPolicyId)])
      }
      if (event.type === 'attempt.started') {
        nesting.push(['attempt', names.get(event.parentPolicyId)])
      }
    }
    expect(nesting).toEqual([
      ['outer', undefined],
      ['selecting', 'outer'],
      ['first', 'selecting'],
      ['second', 'first'],
      ['inner', 'second'],
      ['attempt', 'inner'],
    ])
    expect(new Set(recorder.events.map(({ operationId }) => operationId)).size).toBe(1)
  })

  it('applies the overrides of the call to the branch', async () => {
    const time = createVirtualClock()
    const types: (string | undefined)[] = []
    const selecting = definePolicy({
      name: 'selecting',
      async wrap({ runtime }, next) {
        await next()
        return next.through(passing('branch'), {
          attemptType: 'hedge',
          deadline: Deadline.after(Duration.seconds(1), runtime.time),
        })
      },
    })
    const result = compose(selecting).executeOutcome(
      ({ attempt }) => {
        types.push(attempt.type)
        return attempt.number === 1 ? undefined : time.sleep(Duration.seconds(5))
      },
      { runtime: { time }, semantics: readOnly() },
    )
    await time.advanceByAsync(Duration.seconds(1))
    expect((await result).kind).toBe('timeout')
    expect(types).toEqual(['initial', 'hedge'])
  })

  it('starts nothing once the policy has returned', async () => {
    let late: (() => Promise<{ kind: string }>) | undefined
    let entered = 0
    const branch = definePolicy({
      name: 'branch',
      wrap(_context, next) {
        entered++
        return next()
      },
    })
    const leaking = definePolicy({
      name: 'leaking',
      wrap(_context, next) {
        late = () => next.through(branch)
        return next()
      },
    })
    await compose(leaking).execute(() => 1)
    expect((await late?.())?.kind).toBe('rejected')
    expect(entered).toBe(0)
  })
})

describe('late results after a branch', () => {
  it('withholds a success that the branch would have changed', async () => {
    for (const [changes, expected] of [
      [true, undefined],
      [false, 'success'],
    ] as const) {
      const time = createVirtualClock()
      const branch = changes
        ? definePolicy<null>({
            name: 'supplying',
            suppliesValue: true,
            wrap: (_context, next) => next(),
          })
        : passing('plain')
      const seen: (string | undefined)[] = []
      const waiting = definePolicy<null>({
        name: 'waiting',
        suppliesValue: true,
        async wrap({ runtime }, next) {
          const controller = new AbortController()
          const call = next.through(branch, { signal: controller.signal })
          await runtime.time.sleep(Duration.seconds(1))
          controller.abort()
          await call
          seen.push((await next.waitForOutstanding())?.kind)
          return success(null)
        },
      })
      const result = compose(waiting).execute(() => time.sleep(Duration.seconds(2)), {
        runtime: { time },
      })
      await time.advanceByAsync(Duration.seconds(2))
      expect(await result).toBe(null)
      expect(seen).toEqual([expected])
    }
  })
})

describe('a branch that requires semantics', () => {
  const repeating = definePolicy({
    name: 'repeating',
    requiresSemantics: true,
    wrap: (_context, next) => next(),
  })

  it('is refused unless the policy choosing it declares the requirement', async () => {
    let calls = 0
    const diagnostics: ExecutionDiagnostic['type'][] = []
    const outcome = await compose(through(repeating)).executeOutcome(() => ++calls, {
      semantics: readOnly(),
      onDiagnostic: ({ type }) => diagnostics.push(type),
    })
    expect(outcome.kind === 'failure' && outcome.error instanceof TypeError).toBe(true)
    expect(outcome.kind === 'failure' && String(outcome.error)).toContain('requiresSemantics')
    expect(calls).toBe(0)
    expect(diagnostics).toEqual(['policy.failed'])
  })
})

describe('a transforming branch', () => {
  it('changes the value within the selecting transform', async () => {
    const length = defineTransform<string, number>({
      name: 'length',
      async wrap(_context, next) {
        const outcome = await next()
        return outcome.kind === 'success' ? success(outcome.value.length) : outcome
      },
    })
    const measuring = defineTransform<string, number>({
      name: 'measuring',
      wrap: (_context, next) => next.through(compose(length)),
    })
    expect(await compose(measuring).execute(() => 'four')).toBe(4)
  })
})
