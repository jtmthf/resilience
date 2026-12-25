import { expectTypeOf, it } from 'vitest'
import {
  AttributeKey,
  Attributes,
  checkRepetition,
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
  type Classification,
  type ClassifiedOutcome,
  type Continuation,
  type ExecutionContext,
  type LifecycleEvent,
  type OperationSemantics,
  type OutcomeClassifier,
  type RepetitionDenialReason,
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
    expectTypeOf(outcome).toEqualTypeOf<ClassifiedOutcome<Result>>()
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

it('keeps policies generic over the result of the work', () => {
  expectTypeOf(passThrough).toEqualTypeOf<Policy>()
  definePolicy({
    name: 'generic',
    wrap<T>(context: PolicyContext, next: Continuation<T>) {
      expectTypeOf(context.storage.get(new StorageKey('n', () => 1))).toEqualTypeOf<number>()
      expectTypeOf(next()).toEqualTypeOf<Promise<ClassifiedOutcome<T>>>()
      expectTypeOf(next.waitForOutstanding()).toEqualTypeOf<
        Promise<ClassifiedOutcome<T> | undefined>
      >()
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

it('ties idempotency keys to keyed semantics and reasons to denials', () => {
  const result = checkRepetition({ attempts: [] })
  if (!result.eligible) expectTypeOf(result.reason).toEqualTypeOf<RepetitionDenialReason>()
  const declarations: OperationSemantics[] = [
    { kind: 'keyed-idempotent', key: 'payment-1' },
    // @ts-expect-error Keyed idempotency requires a key.
    { kind: 'keyed-idempotent' },
    // @ts-expect-error Only keyed idempotency accepts a key.
    { kind: 'idempotent', key: 'payment-1' },
    // @ts-expect-error Non-idempotent work can never overlap.
    { kind: 'non-idempotent', concurrencySafe: true },
  ]
  expectTypeOf(declarations).toEqualTypeOf<OperationSemantics[]>()
})
