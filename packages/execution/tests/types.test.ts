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
  type Classification,
  type ClassifiedOutcome,
  type Continuation,
  type ExecutionContext,
  type LifecycleEvent,
  type LifecycleObserver,
  type OutcomeClassifier,
  type Policy,
  type PolicyContext,
  type PolicyEvent,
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

it('requires specialized observer filters and restricts custom policy event types', () => {
  const settledObserver: LifecycleObserver<AttemptSettledEvent> = {
    types: ['attempt.settled'],
    onEvent(event) {
      expectTypeOf(event).toEqualTypeOf<AttemptSettledEvent>()
    },
  }
  expectTypeOf(settledObserver.types).toEqualTypeOf<readonly 'attempt.settled'[]>()
  expectTypeOf(settledObserver).toEqualTypeOf<LifecycleObserver<AttemptSettledEvent>>()

  // @ts-expect-error A specialized observer must declare the event types it handles.
  const missingTypes: LifecycleObserver<AttemptSettledEvent> = {
    onEvent() {},
  }
  expectTypeOf(missingTypes).toEqualTypeOf<LifecycleObserver<AttemptSettledEvent>>()

  const wrongFilter: LifecycleObserver<AttemptSettledEvent> = {
    // @ts-expect-error A specialized observer can only filter to its own event type.
    types: ['operation.started'],
    onEvent() {},
  }
  expectTypeOf(wrongFilter).toEqualTypeOf<LifecycleObserver<AttemptSettledEvent>>()

  const customObserver: LifecycleObserver<
    PolicyEvent<'policy.custom.audit.decision', { decision: string }>
  > = {
    types: ['policy.custom.audit.decision'],
    onEvent(event) {
      expectTypeOf(event).toEqualTypeOf<
        PolicyEvent<'policy.custom.audit.decision', { decision: string }>
      >()
      expectTypeOf(event.payload).toEqualTypeOf<{ decision: string }>()
    },
  }
  expectTypeOf(customObserver).toEqualTypeOf<
    LifecycleObserver<PolicyEvent<'policy.custom.audit.decision', { decision: string }>>
  >()

  definePolicy({
    name: 'emitter',
    wrap(context, next) {
      context.emitEvent('policy.custom.audit.decision', () => ({ decision: 'allow' }))
      // @ts-expect-error Reserved lifecycle event names cannot be emitted by a policy.
      context.emitEvent('operation.started', () => ({ decision: 'forged' }))
      // @ts-expect-error Policy events must be namespaced under policy.custom.*.
      context.emitEvent('decision', () => ({ decision: 'allow' }))
      return next()
    },
  })
})
