// An operation that nothing observes is created late, or never. Observing the same operation
// must not change what its caller gets or what its work sees.
import { array, assert, constant, constantFrom, integer, oneof, property, record } from 'fast-check'
import { describe, expect, it } from '@fixture/test-runner'
import {
  compose,
  definePolicy,
  type AttemptContext,
  type OperationSemantics,
  type Policy,
} from '@resiliencejs/execution'
import { immediate } from '@resiliencejs/schedule'
import { aggregateErrors, fallback, fallbackValue, retry, timeout } from '../src/index.js'

const passThrough = definePolicy({ name: 'pass-through', wrap: (_context, next) => next() })

// Only some policies let the kernel defer the operation, and one that does not is enough to
// prevent it. Weights keep most pipelines deferrable, with failures that reach every retry.
const layer = record({
  kind: oneof(
    { weight: 8, arbitrary: constant('retry') },
    { weight: 4, arbitrary: constantFrom('aggregate', 'fallback', 'provider') },
    { weight: 1, arbitrary: constantFrom('timeout', 'custom') },
  ),
  limit: integer({ min: 1, max: 4 }),
})

function createPolicy({ kind, limit }: { kind: string; limit: number }): Policy<unknown> {
  switch (kind) {
    case 'retry':
      return retry({ schedule: immediate(), maxAttempts: limit })
    case 'aggregate':
      return retry({ schedule: immediate(), maxAttempts: limit, exhaustion: aggregateErrors() })
    case 'fallback':
      return fallbackValue(`supplied ${limit}`)
    case 'provider':
      // The provider fails too, so that policies around it have something to act on.
      return fallback(() => Promise.reject(new Error(`provider ${limit}`)))
    case 'timeout':
      return timeout('1m')
    default:
      return passThrough
  }
}

const scenario = record({
  layers: array(layer, { maxLength: 4 }),
  semantics: constantFrom<OperationSemantics>(
    { kind: 'read-only' },
    { kind: 'keyed-idempotent', key: 'load' },
    { kind: 'idempotent' },
    { kind: 'non-idempotent' },
  ),
  // How each call of the work behaves. Later calls repeat the last.
  calls: array(
    record({
      result: oneof(
        { weight: 5, arbitrary: constantFrom('throw', 'reject') },
        { weight: 1, arbitrary: constantFrom('value', 'resolve') },
      ),
      readsContext: oneof(
        { weight: 5, arbitrary: constant(false) },
        { weight: 1, arbitrary: constant(true) },
      ),
    }),
    { minLength: 1, maxLength: 8 },
  ),
})
type Scenario = typeof scenario extends { generate: (...args: never) => { value: infer Value } }
  ? Value
  : never

async function run({ layers, semantics, calls }: Scenario, isObserved: boolean) {
  const seen: unknown[] = []
  const signals: AbortSignal[] = []
  let count = 0
  const work = (context: AttemptContext) => {
    const { result, readsContext } =
      calls[Math.min(count, calls.length - 1)] ?? expect.unreachable()
    count++
    if (readsContext) {
      const { attempt, operation, signal } = context
      seen.push([count, attempt.number, attempt.type, operation.name, signal.aborted])
      signals.push(signal)
    }
    if (result === 'throw') throw new Error(`call ${count}`)
    if (result === 'reject') return Promise.reject(new Error(`call ${count}`))
    return result === 'value' ? count : Promise.resolve(count)
  }
  const pipeline = compose(...layers.map(createPolicy))
  const settled = await pipeline
    .execute(work, {
      semantics,
      name: 'load',
      observers: isObserved ? [{ onEvent: () => {} }] : undefined,
    })
    .then(
      (value) => ({ value }),
      (error: unknown) => ({ error: describeError(error) }),
    )
  return { settled, count, seen, aborted: signals.map(({ aborted }) => aborted) }
}

function describeError(error: unknown): unknown {
  if (!(error instanceof Error)) return error
  const nested = error instanceof AggregateError ? error.errors.map(describeError) : []
  return [error.name, error.message, nested]
}

describe('an operation that nothing observes', () => {
  it('agrees with the same operation under an observer', async () => {
    await assert(
      property(scenario, async (generated) => {
        expect(await run(generated, false)).toEqual(await run(generated, true))
      }),
      { numRuns: 500 },
    )
  })
})
