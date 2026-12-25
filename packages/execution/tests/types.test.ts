import { expectTypeOf, it } from 'vitest'
import {
  AttributeKey,
  Attributes,
  compose,
  definePolicy,
  execute,
  executeOutcome,
  rejected,
  RejectionError,
  StorageKey,
  success,
  start,
  type ExecutionHandle,
  type AttemptContext,
  type AttemptSettledEvent,
  type Continuation,
  type LifecycleEvent,
  type Outcome,
  type Policy,
  type PolicyContext,
} from '../src/index.js'

const passThrough = definePolicy({ name: 'pass through', wrap: (_context, next) => next() })

it('infers the fulfilled result and narrows each outcome', async () => {
  const work = (context: AttemptContext) =>
    Promise.resolve({ ok: false, id: context.operation.id } as const)
  type Result = { readonly ok: false; readonly id: symbol }
  for (const runner of [
    { start, execute, executeOutcome },
    compose(),
    compose(passThrough, compose()),
  ]) {
    expectTypeOf(runner.start(work)).toEqualTypeOf<ExecutionHandle<Result>>()
    expectTypeOf(runner.execute(work)).toEqualTypeOf<Promise<Result>>()
    const outcome = await runner.executeOutcome(work)
    expectTypeOf(outcome).toEqualTypeOf<Outcome<Result>>()
    if (outcome.kind === 'success') {
      expectTypeOf(outcome.value).toEqualTypeOf<Result>()
    } else if (outcome.kind === 'rejected') {
      expectTypeOf(outcome.error).toEqualTypeOf<RejectionError>()
    } else {
      expectTypeOf(outcome.error).toEqualTypeOf<unknown>()
    }
  }
})

it('narrows lifecycle events by type', () => {
  type Settled = Extract<LifecycleEvent, { type: 'attempt.settled' }>
  expectTypeOf<Settled>().toEqualTypeOf<AttemptSettledEvent>()
  expectTypeOf<Settled['outcome']>().toEqualTypeOf<
    'success' | 'failure' | 'timeout' | 'cancelled'
  >()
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

it('keeps policies generic over the result of the work', () => {
  expectTypeOf(passThrough).toEqualTypeOf<Policy>()
  definePolicy({
    name: 'generic',
    wrap<T>(context: PolicyContext, next: Continuation<T>) {
      expectTypeOf(context.storage.get(new StorageKey('n', () => 1))).toEqualTypeOf<number>()
      expectTypeOf(next()).toEqualTypeOf<Promise<Outcome<T>>>()
      return next({ attributes: new Attributes() })
    },
  })
  definePolicy({
    name: 'overriding',
    // @ts-expect-error An override cannot replace the operation.
    wrap: (context, next) => next({ operation: context.operation }),
  })
  // @ts-expect-error A type-preserving policy cannot substitute its own type.
  definePolicy({ name: 'replacing', wrap: () => Promise.resolve(success('cached')) })
  // @ts-expect-error A policy needs a name.
  definePolicy({ wrap: () => Promise.resolve(rejected(new RejectionError())) })
  // @ts-expect-error A rejection needs a RejectionError.
  rejected(new Error('full'))
  // @ts-expect-error Work is not a policy.
  compose(() => 'work')
})
