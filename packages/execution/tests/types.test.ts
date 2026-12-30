import { expectTypeOf, it } from 'vitest'
import {
  AttributeKey,
  Attributes,
  checkRepetition,
  compose,
  definePolicy,
  defineTransform,
  execute,
  executeOutcome,
  operation,
  readOnly,
  rejected,
  RejectionError,
  StorageKey,
  success,
  start,
  type ExecutionHandle,
  type ExecutionOptions,
  type AttemptContext,
  type AttemptSettledEvent,
  type AttemptStartedEvent,
  type Classification,
  type ClassifiedOutcome,
  type Continuation,
  type ExecutionContext,
  type LifecycleEvent,
  type LifecycleObserver,
  type OperationQuiescentEvent,
  type OperationSemantics,
  type OutcomeClassifier,
  type RepetitionDenialReason,
  type Policy,
  type PolicyContext,
  type PolicyEvent,
  type Pipeline,
} from '../src/index.js'
import { defineReaction } from '../src/internal.js'
import type { EventDelivery } from '../src/event-delivery.js'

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

it('publishes each lifecycle event only under its own name', () => {
  const check = (
    publish: EventDelivery['publish'],
    events: {
      readonly started: AttemptStartedEvent
      readonly quiescent: OperationQuiescentEvent
      readonly audit: PolicyEvent<'policy.custom.audit'>
      readonly custom: PolicyEvent
    },
  ): void => {
    publish('attempt.started', () => events.started)
    publish('attempt.started', () => undefined)
    publish('policy.custom.audit', () => events.audit)
    publish(events.custom.type, () => events.custom)
    // @ts-expect-error An event cannot be published under another event's name.
    publish('attempt.started', () => events.quiescent)
    // @ts-expect-error A kernel event cannot be published as a custom policy event.
    publish('policy.custom.audit', () => events.quiescent)
    // @ts-expect-error A custom policy event cannot be published as a kernel event.
    publish('attempt.started', () => events.audit)
    // @ts-expect-error A custom policy event cannot be published under another custom name.
    publish('policy.custom.decision', () => events.audit)
    // @ts-expect-error A custom policy event needs a name that matches its type.
    publish('policy.custom.audit', () => events.custom)
    // @ts-expect-error Unknown names have no event.
    publish('attempt.unknown', () => events.started)
  }
  expectTypeOf(check).returns.toEqualTypeOf<void>()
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
  expectTypeOf(passThrough).toExtend<Policy>()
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

it('checks transforms from the work out through nested pipelines', () => {
  const fallback = defineTransform<number, number | null>({
    name: 'fallback',
    async wrap(_context, next) {
      const result = await next()
      return result.kind === 'failure' ? success(null) : result
    },
  })
  const length = defineTransform<string, number>({
    name: 'length',
    async wrap(_context, next) {
      const result = await next()
      return result.kind === 'success' ? success(result.value.length) : result
    },
  })
  const pipeline = compose(
    passThrough,
    compose(fallback),
    passThrough,
    compose(length, passThrough),
  )
  const work = () => Promise.resolve('value')
  expectTypeOf(pipeline.execute(work)).toEqualTypeOf<Promise<number | null>>()
  expectTypeOf(pipeline.start(work)).toEqualTypeOf<ExecutionHandle<number | null>>()
  expectTypeOf(pipeline.observe()).toEqualTypeOf(pipeline)
  expectTypeOf(pipeline.executeOutcome(work)).toEqualTypeOf<
    Promise<ClassifiedOutcome<number | null>>
  >()
  // @ts-expect-error The innermost transform expects a string.
  void pipeline.execute(() => 42)
  // @ts-expect-error A nullable number cannot feed a string transform.
  compose(length, compose(fallback))
  const unordered = [length, fallback]
  // @ts-expect-error Only a tuple establishes the order of transformations.
  compose(...unordered)
  const maybeFallback = (enabled: boolean) => (enabled ? fallback : passThrough)
  // @ts-expect-error One possible inner policy returns a nullable number.
  compose(length, maybeFallback(true))
})

it('adds the values that policies supply to whatever the work returns', async () => {
  const orNull = definePolicy<null>({
    name: 'or null',
    suppliesValue: true,
    async wrap(_context, next) {
      const result = await next()
      return result.kind === 'failure' ? success(null) : result
    },
  })
  const orFalse = definePolicy<false>({
    name: 'or false',
    suppliesValue: true,
    wrap: (_context, next) => next(),
  })
  const length = defineTransform<string, number>({
    name: 'length',
    async wrap(_context, next) {
      const result = await next()
      return result.kind === 'success' ? success(result.value.length) : result
    },
  })
  const text = () => Promise.resolve('value')

  const pipeline = compose(passThrough, compose(orNull), passThrough, orFalse).observe()
  expectTypeOf(pipeline).toEqualTypeOf<Pipeline<null | false>>()
  expectTypeOf(pipeline.execute(text)).toEqualTypeOf<Promise<string | null | false>>()
  expectTypeOf(pipeline.start(() => 1)).toEqualTypeOf<ExecutionHandle<number | null | false>>()
  await pipeline.executeOutcome(text, {
    classifiers: [
      (outcome) => {
        if (outcome.kind === 'success') {
          expectTypeOf(outcome.value).toEqualTypeOf<string | null | false>()
        }
      },
    ],
  })

  const outside = compose(orNull, length)
  expectTypeOf(outside.execute(text)).toEqualTypeOf<Promise<number | null>>()
  // @ts-expect-error The transform still expects a string from the work.
  void outside.execute(() => 1)

  const describeValue = defineTransform<string | null, number>({
    name: 'describe',
    wrap: () => Promise.resolve(success(0)),
  })
  expectTypeOf(compose(describeValue, orNull).execute(text)).toEqualTypeOf<Promise<number>>()
  // @ts-expect-error The enclosing transform does not accept null.
  compose(length, orNull)

  // A transform that accepts anything replaces its value instead of adding to it.
  const replace = defineTransform<unknown, number>({
    name: 'replace',
    wrap: () => Promise.resolve(success(0)),
  })
  expectTypeOf(compose(compose(replace)).execute(text)).toEqualTypeOf<Promise<number>>()

  // @ts-expect-error A policy can only supply the type it declares.
  definePolicy<null>({ name: 'x', suppliesValue: true, wrap: async () => success('cached') })
  // @ts-expect-error A policy that supplies a value has to say so at runtime too.
  definePolicy<null>({ name: 'x', wrap: async () => success(null) })
  // @ts-expect-error A supplied value cannot be hidden behind a policy that supplies none.
  const hidden: Policy = orNull
  expectTypeOf(hidden).toExtend<Policy>()
  // @ts-expect-error Nor can it be mistaken for another type.
  const mistaken: Pipeline<string> = compose(orNull)
  expectTypeOf(mistaken).toExtend<Pipeline<string>>()
  expectTypeOf(compose(orNull)).toExtend<Pipeline<null | string>>()
  expectTypeOf(compose()).toExtend<Pipeline<null>>()
})

it('unwraps work before transformation and awaits the final execute value', () => {
  const promised = defineTransform<number, Promise<string>>({
    name: 'promised',
    wrap: () => Promise.resolve(success(Promise.resolve('answer'))),
  })
  const consume = defineTransform<Promise<string>, string>({
    name: 'consume',
    async wrap(_context, next) {
      const result = await next()
      return result.kind === 'success' ? success(await result.value) : result
    },
  })
  const work = () => Promise.resolve(1)
  expectTypeOf(compose(promised).execute(work)).toEqualTypeOf<Promise<string>>()
  expectTypeOf(compose(compose(consume), promised).execute(work)).toEqualTypeOf<Promise<string>>()
  // @ts-expect-error Work yields a fulfilled string to the innermost policy.
  void compose(passThrough, compose(consume)).execute(() => Promise.resolve('answer'))
  expectTypeOf(compose(promised).execute(operation(work, readOnly()))).toEqualTypeOf<
    Promise<string>
  >()
  // @ts-expect-error The operation still has to satisfy the transform's input.
  void compose(promised).execute(operation(() => 'invalid', readOnly()))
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

it('requires semantics when either alternative can repeat, preserving transformed results', () => {
  const repeating = definePolicy({
    name: 'repeat',
    requiresSemantics: true,
    wrap: (_, next) => next(),
  })
  const choose = (enabled: boolean) => (enabled ? compose(repeating) : compose(passThrough))
  const pipeline = compose(passThrough, choose(true)).observe()
  const length = defineTransform<string, number>({
    name: 'length',
    async wrap(_, next) {
      const result = await next()
      return result.kind === 'success' ? success(result.value.length) : result
    },
  })
  const transformed = compose(length, compose(pipeline)).observe()
  const work = async () => 'value'
  const declared = operation(work, readOnly())
  const options = { semantics: readOnly() }
  expectTypeOf(pipeline.start(declared)).toEqualTypeOf<ExecutionHandle<string>>()
  expectTypeOf(pipeline.execute(work, options)).toEqualTypeOf<Promise<string>>()
  expectTypeOf(pipeline.executeOutcome(declared)).toEqualTypeOf<
    Promise<ClassifiedOutcome<string>>
  >()
  expectTypeOf(transformed.start(work, options)).toEqualTypeOf<ExecutionHandle<number>>()
  expectTypeOf(transformed.execute(declared)).toEqualTypeOf<Promise<number>>()
  expectTypeOf(transformed.executeOutcome(work, options)).toEqualTypeOf<
    Promise<ClassifiedOutcome<number>>
  >()

  const alternative = (enabled: boolean) => (enabled ? repeating : passThrough)
  const maybeLength = (enabled: boolean) => (enabled ? length : repeating)
  const mixed = compose(maybeLength(true))
  expectTypeOf(mixed.execute(work, options)).toEqualTypeOf<Promise<number | string>>()
  const select = (enabled: boolean) => (enabled ? pipeline : transformed)
  const selected = select(true)
  const optional: ExecutionOptions = {}
  expectTypeOf(pipeline.execute(declared, optional)).toEqualTypeOf<Promise<string>>()
  void pipeline.execute((context) => context.attempt.number, {
    semantics: readOnly(),
    classifiers: [
      (outcome) => {
        if (outcome.kind === 'success') expectTypeOf(outcome.value).toEqualTypeOf<number>()
        return {}
      },
    ],
  })
  expectTypeOf(selected.execute(declared)).toEqualTypeOf<Promise<number> | Promise<string>>()
  expectTypeOf(selected.execute(work, options)).toEqualTypeOf<Promise<number> | Promise<string>>()
  const nested = compose(passThrough, transformed)
  expectTypeOf(nested.execute(declared)).toEqualTypeOf<Promise<number>>()
  const invalid = () => {
    // @ts-expect-error Options must guarantee the presence of semantics.
    void pipeline.execute(work, optional)
    // @ts-expect-error Both possible pipelines require semantics.
    void selected.execute(work)
    // @ts-expect-error The inner transform requires a string.
    void nested.execute(() => 42, options)
    // @ts-expect-error A policy alternative can require semantics.
    void compose(alternative(true)).execute(work)
    // @ts-expect-error A transforming alternative cannot hide the requirement.
    void mixed.execute(work)
    // @ts-expect-error Either branch can require explicit semantics.
    pipeline.start(work)
    // @ts-expect-error An empty options object supplies no semantics.
    void pipeline.execute(work, {})
    // @ts-expect-error Undefined is not an explicit declaration.
    void pipeline.executeOutcome(work, { semantics: undefined })
    // @ts-expect-error The transform preserves the requirement.
    transformed.start(work)
    // @ts-expect-error The transform preserves the requirement.
    void transformed.execute(work)
    // @ts-expect-error The transform preserves the requirement.
    void transformed.executeOutcome(work)
  }
  expectTypeOf(invalid).returns.toEqualTypeOf<void>()
})

it('keeps supplied types through extended policies, classes and required semantics', () => {
  interface Extended<Added> extends Policy<Added> {
    readonly extra: string
  }
  class Plain {
    readonly name = 'plain'
    wrap<T>(_context: PolicyContext, next: Continuation<T>) {
      return next()
    }
  }
  const work = () => 'value'
  const run = (extended: Extended<null>) =>
    compose(extended, new Plain(), passThrough).execute(work)
  expectTypeOf(run).returns.toEqualTypeOf<Promise<string | null>>()

  const repeating = definePolicy<null>({
    name: 'repeating',
    suppliesValue: true,
    requiresSemantics: true,
    wrap: (_context, next) => next(),
  })
  const length = defineTransform<string, number>({
    name: 'length',
    wrap: () => Promise.resolve(success(0)),
  })
  const options = { semantics: readOnly() }
  const pipeline = compose(passThrough, compose(repeating)).observe()
  expectTypeOf(pipeline.execute(work, options)).toEqualTypeOf<Promise<string | null>>()
  expectTypeOf(compose(pipeline, length).execute(work, options)).toEqualTypeOf<
    Promise<number | null>
  >()
  const choose = (enabled: boolean) => (enabled ? pipeline : compose(length, compose(passThrough)))
  expectTypeOf(compose(choose(true)).execute(work, options)).toEqualTypeOf<
    Promise<string | number | null>
  >()
  const invalid = () => {
    // @ts-expect-error Supplying a value does not lift the need for semantics.
    void pipeline.execute(work)
    // @ts-expect-error The enclosing transform does not accept null.
    compose(length, pipeline)
  }
  expectTypeOf(invalid).returns.toEqualTypeOf<void>()
})

it('composes arrays of policies, including those of another pipeline', () => {
  const orNull = definePolicy<null>({
    name: 'or null',
    suppliesValue: true,
    wrap: (_context, next) => next(),
  })
  const length = defineTransform<string, number>({
    name: 'length',
    wrap: () => Promise.resolve(success(0)),
  })
  const work = () => 'value'
  const plain: readonly Policy[] = compose(passThrough).policies
  expectTypeOf(compose(...plain)).toEqualTypeOf<Pipeline>()
  expectTypeOf(compose(...compose(orNull).policies).execute(work)).toEqualTypeOf<
    Promise<string | null>
  >()
  const supplying = [orNull, passThrough]
  expectTypeOf(compose(passThrough, ...supplying).execute(work)).toEqualTypeOf<
    Promise<string | null>
  >()
  const pipelines = [compose(orNull)]
  expectTypeOf(compose(...pipelines).execute(work)).toEqualTypeOf<Promise<string | null>>()
  // @ts-expect-error The enclosing transform does not accept null.
  compose(length, ...supplying)
})

it('infers what continuing through a chosen pipeline returns', () => {
  const orNull = definePolicy<null>({
    name: 'or null',
    suppliesValue: true,
    wrap: (_context, next) => next(),
  })
  const length = defineTransform<string, number>({
    name: 'length',
    wrap: () => Promise.resolve(success(0)),
  })
  const repeating = definePolicy({
    name: 'repeating',
    requiresSemantics: true,
    wrap: (_context, next) => next(),
  })
  const inspect = (next: Continuation<string>) => {
    expectTypeOf(next.through(passThrough)).toEqualTypeOf<Promise<ClassifiedOutcome<string>>>()
    expectTypeOf(next.through(compose(repeating))).toEqualTypeOf<
      Promise<ClassifiedOutcome<string>>
    >()
    expectTypeOf(next.through(compose(orNull))).toEqualTypeOf<
      Promise<ClassifiedOutcome<string | null>>
    >()
    expectTypeOf(next.through(length)).toEqualTypeOf<Promise<ClassifiedOutcome<number>>>()
    expectTypeOf(next.through(compose(length, repeating))).toEqualTypeOf<
      Promise<ClassifiedOutcome<number>>
    >()
  }
  expectTypeOf(inspect).returns.toEqualTypeOf<void>()
  const invalid = (next: Continuation<number>) => {
    // @ts-expect-error The transform expects a string from the rest of the pipeline.
    void next.through(length)
  }
  expectTypeOf(invalid).returns.toEqualTypeOf<void>()
  const choose = (enabled: boolean) => (enabled ? compose(length) : compose(orNull))
  const chooseRepeating = (enabled: boolean) =>
    enabled ? compose(length, repeating) : compose(passThrough, repeating)
  const mixed = (next: Continuation<string>) => {
    // @ts-expect-error A choice that may not transform cannot return only the transformed type.
    void next.through(choose(true))
    // @ts-expect-error Nor can one whose choices require semantics.
    void next.through(chooseRepeating(true))
  }
  expectTypeOf(mixed).returns.toEqualTypeOf<void>()
  // @ts-expect-error The policy has to declare that it can supply null.
  definePolicy({ name: 'hiding', wrap: (_context, next) => next.through(orNull) })
})

it('types the context of inline work in a transforming pipeline that requires semantics', () => {
  const repeating = definePolicy({
    name: 'repeating',
    requiresSemantics: true,
    wrap: (_context, next) => next(),
  })
  const length = defineTransform<string, number>({
    name: 'length',
    wrap: () => Promise.resolve(success(0)),
  })
  const pipeline = compose(length, repeating)
  const options = { semantics: readOnly() }
  expectTypeOf(pipeline.execute(({ attempt }) => `call ${attempt.number}`, options)).toEqualTypeOf<
    Promise<number>
  >()
  expectTypeOf(
    pipeline.start(async ({ signal }) => `aborted: ${signal.aborted}`, options).outcome,
  ).toEqualTypeOf<Promise<ClassifiedOutcome<number>>>()
  const invalid = () => {
    // @ts-expect-error The transform reads a string.
    void pipeline.execute(({ attempt }) => attempt.number, options)
    // @ts-expect-error Nor does it accept a promise for a number.
    void pipeline.execute(({ attempt }) => Promise.resolve(attempt.number), options)
    // @ts-expect-error Nor an operation that returns one.
    void pipeline.execute(operation(() => 1, readOnly()))
  }
  expectTypeOf(invalid).returns.toEqualTypeOf<void>()
})

it('holds a reaction to the same declarations as a policy', () => {
  const respond = () => success(null)
  expectTypeOf(defineReaction({ name: 'x' })).toEqualTypeOf<Policy>()
  expectTypeOf(defineReaction<null>({ name: 'x', suppliesValue: true, respond })).toEqualTypeOf<
    Policy<null>
  >()
  const demanding = defineReaction({ name: 'x', requiresSemantics: true })
  const supplying = defineReaction<null>({
    name: 'x',
    suppliesValue: true,
    requiresSemantics: true,
    respond,
  })
  expectTypeOf(demanding.requiresSemantics).toEqualTypeOf<true>()
  expectTypeOf(supplying.requiresSemantics).toEqualTypeOf<true>()
  const invalid = () => {
    // @ts-expect-error A policy that supplies values must say so at runtime.
    defineReaction<null>({ name: 'x', respond })
    // @ts-expect-error Only a policy that can respond can answer.
    defineReaction({ name: 'x', answer: () => undefined })
    // @ts-expect-error The pipeline needs semantics.
    void compose(supplying).execute(() => 'value')
  }
  expectTypeOf(invalid).returns.toEqualTypeOf<void>()
})
