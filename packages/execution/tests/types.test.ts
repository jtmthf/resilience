import { expectTypeOf, it } from 'vitest'
import {
  AttributeKey,
  Attributes,
  compose,
  execute,
  executeOutcome,
  type AttemptContext,
  type AttemptSettledEvent,
  type Classification,
  type ClassifiedOutcome,
  type ExecutionContext,
  type LifecycleEvent,
  type OutcomeClassifier,
} from '../src/index.js'

it('infers the fulfilled result and narrows each outcome', async () => {
  const work = (context: AttemptContext) =>
    Promise.resolve({ ok: false, id: context.operation.id } as const)
  type Result = { readonly ok: false; readonly id: symbol }
  for (const runner of [{ execute, executeOutcome }, compose()]) {
    expectTypeOf(runner.execute(work)).toEqualTypeOf<Promise<Result>>()
    const outcome = await runner.executeOutcome(work)
    expectTypeOf(outcome).toEqualTypeOf<ClassifiedOutcome<Result>>()
    if (outcome.kind === 'success') {
      expectTypeOf(outcome.value).toEqualTypeOf<Result>()
    } else {
      expectTypeOf(outcome.error).toEqualTypeOf<unknown>()
    }
  }
})

it('narrows lifecycle events by type', () => {
  type Settled = Extract<LifecycleEvent, { type: 'attempt.settled' }>
  expectTypeOf<Settled>().toEqualTypeOf<AttemptSettledEvent>()
  expectTypeOf<Settled['outcome']>().toEqualTypeOf<
    'success' | 'failure' | 'timeout' | 'cancelled' | 'rejected'
  >()
  expectTypeOf<Settled['classification']>().toEqualTypeOf<Classification>()
})

it('infers outcome values and execution contexts for classifiers', async () => {
  const work = () => Promise.resolve({ status: 503 } as const)
  await executeOutcome(work, {
    classifiers: [
      (outcome, context) => {
        expectTypeOf(context).toEqualTypeOf<ExecutionContext>()
        if (outcome.kind === 'success') {
          expectTypeOf(outcome.value).toEqualTypeOf<{ readonly status: 503 }>()
        } else {
          expectTypeOf(outcome.error).toEqualTypeOf<unknown>()
        }
        return { failureCategory: 'dependency-limited' }
      },
    ],
  })
  const incompatible: OutcomeClassifier<{ readonly status: 200 }> = () => ({})
  await executeOutcome(work, {
    classifiers: [
      // @ts-expect-error A classifier for a different successful value is incompatible.
      incompatible,
    ],
  })
})

it('infers attributes from the key and preserves attempt information', async () => {
  const key = new AttributeKey<number>('count')
  const attrs = new Attributes().with(key, 1)
  expectTypeOf(attrs.get(key)).toEqualTypeOf<number | undefined>()
  const branch = await execute((ctx) => ctx.withAttribute(key, 2))
  expectTypeOf(branch).toEqualTypeOf<AttemptContext>()
  expectTypeOf(branch.attributes.get(key)).toEqualTypeOf<number | undefined>()
  // @ts-expect-error A number key cannot bind a string.
  attrs.with(key, 'two')
  // @ts-expect-error A caller cannot widen a key to store arbitrary values.
  branch.withAttribute<unknown>(key, 'two')
})
