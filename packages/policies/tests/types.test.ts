import {
  compose,
  definePolicy,
  defineTransform,
  operation,
  readOnly,
  RepetitionTimeoutError,
  success,
  type ClassifiedOutcome,
  type ExecutionContext,
  type ExecutionHandle,
  type LifecycleObserver,
  type Outcome,
  type OutcomeKind,
  type Pipeline,
  type TransformPipeline,
} from '@resiliencejs/execution'
import { immediate } from '@resiliencejs/schedule'
import { Deadline, WallClockInstant, type Duration } from '@resiliencejs/time'
import { expect, expectTypeOf, it } from 'vitest'
import {
  deadline,
  fallback,
  fallbackValue,
  poll,
  repeat,
  retry,
  timeout,
  when,
  type CollectingPolicy,
  type ExecutablePolicy,
  type ExplicitExecutablePolicy,
  type FallbackEvent,
  type PollEvent,
  type RepeatEvent,
} from '../src/index.js'

const guestOf = (name: string) => fallback({ name })
const user = () => Promise.resolve({ name: 'Ada' })
type User = { name: string }

it('widens the result of any work with the fallback value', () => {
  const guest = fallback({ guest: true })
  type Guest = { guest: boolean }
  expectTypeOf(guest).toEqualTypeOf<ExecutablePolicy<Guest>>()
  expectTypeOf(guest.execute(user)).toEqualTypeOf<Promise<User | Guest>>()
  expectTypeOf(guest.executeOutcome(user)).toEqualTypeOf<Promise<ClassifiedOutcome<User | Guest>>>()
  expectTypeOf(guest.start(() => 1)).toEqualTypeOf<ExecutionHandle<number | Guest>>()
  expectTypeOf(compose(fallback(null), compose()).execute(user)).toEqualTypeOf<
    Promise<User | null>
  >()
})

it('infers provider results and the arguments of callbacks', () => {
  const provided = fallback(
    (outcome, context) => {
      expectTypeOf(outcome).toEqualTypeOf<ClassifiedOutcome<unknown>>()
      expectTypeOf(context).toEqualTypeOf<ExecutionContext>()
      return context.operation.name === undefined ? 1 : Promise.resolve(null)
    },
    {
      when(outcome, context) {
        expectTypeOf(outcome).toEqualTypeOf<ClassifiedOutcome<unknown>>()
        expectTypeOf(context).toEqualTypeOf<ExecutionContext>()
        return Promise.resolve(true)
      },
    },
  )
  expectTypeOf(provided.execute(user)).toEqualTypeOf<Promise<User | 1 | null>>()
  // @ts-expect-error A predicate answers with a boolean.
  fallback(null, { when: () => 'yes' })
  // @ts-expect-error A misspelled option is not ignored.
  fallback(null, { on: () => true })
})

it('requires functions to be marked as values when they are not providers', () => {
  const double = (value: number): number => value * 2
  // @ts-expect-error A function that is not a provider needs fallbackValue.
  fallback(double)
  const ambiguous = (): string | ((value: number) => number) => double
  // @ts-expect-error A value that might be a function needs fallbackValue.
  fallback(ambiguous())
  expectTypeOf(fallbackValue(double).execute(user)).toEqualTypeOf<
    Promise<User | ((value: number) => number)>
  >()
})

it('checks the fallback value against an enclosing transform', () => {
  const nameOf = defineTransform<User, string>({
    name: 'name',
    async wrap(_context, next) {
      const outcome = await next()
      return outcome.kind === 'success' ? success(outcome.value.name) : outcome
    },
  })
  expectTypeOf(compose(nameOf, fallback({ name: 'guest' })).execute(user)).toEqualTypeOf<
    Promise<string>
  >()
  expectTypeOf(compose(fallback(null), nameOf).execute(user)).toEqualTypeOf<
    Promise<string | null>
  >()
  // A collection of different fallbacks shares a wider type.
  const shared: ExecutablePolicy<unknown>[] = [guestOf('guest'), fallback(null)]
  expectTypeOf(compose(...shared).execute(user)).toEqualTypeOf<Promise<unknown>>()
  // @ts-expect-error The transform cannot read a name from null.
  compose(nameOf, fallback(null))
})

it('types the payload of fallback events', () => {
  const observer: LifecycleObserver<FallbackEvent> = {
    types: ['policy.custom.fallback.selected'],
    onEvent(event) {
      expectTypeOf(event.payload).toEqualTypeOf<{ readonly recovered: OutcomeKind }>()
    },
  }
  expectTypeOf(observer).toExtend<LifecycleObserver<FallbackEvent>>()
})

it('infers the result of direct execution', () => {
  const work = () => Promise.resolve({ name: 'Ada' })
  for (const limited of [timeout('1s'), deadline('1s'), deadline(Deadline.never)]) {
    expectTypeOf(limited).toEqualTypeOf<ExecutablePolicy>()
    expectTypeOf(limited.execute(work)).toEqualTypeOf<Promise<User>>()
    expectTypeOf(limited.executeOutcome(work)).toEqualTypeOf<Promise<ClassifiedOutcome<User>>>()
    expectTypeOf(limited.start(work)).toEqualTypeOf<ExecutionHandle<User>>()
  }
})

it('composes like any other policy', () => {
  const plain = definePolicy({ name: 'plain', wrap: (_context, next) => next() })
  const measuring = defineTransform<string, number>({
    name: 'measuring',
    async wrap(_context, next) {
      const outcome = await next()
      return outcome.kind === 'success' ? success(outcome.value.length) : outcome
    },
  })
  expectTypeOf(compose(deadline('2s'), timeout('1s'), plain)).toEqualTypeOf<Pipeline>()
  expectTypeOf(compose(timeout('1s'), measuring, timeout('1s'))).toEqualTypeOf<
    TransformPipeline<string, number>
  >()
})

it('rejects invalid configuration', () => {
  // @ts-expect-error a bare number has no unit
  expect(() => timeout(1000)).toThrow(TypeError)
  // @ts-expect-error an instance is a string
  expect(() => timeout('1s', { instance: 1 })).toThrow(TypeError)
  // @ts-expect-error a bare number has no unit
  expect(() => deadline(1000)).toThrow(TypeError)
  // @ts-expect-error a wall-clock target must be anchored with Deadline.at first
  expect(() => deadline(WallClockInstant.fromEpochNanoseconds(0n))).toThrow(TypeError)
  // @ts-expect-error an instance is a string
  expect(() => deadline('1s', { instance: 1 })).toThrow(TypeError)
  // @ts-expect-error a retry either suppresses or waits
  expect(() => retry({ onOutstanding: true })).toThrow(TypeError)
})

it('infers the union of what either branch of a conditional returns', () => {
  const length = defineTransform<string, number>({
    name: 'length',
    wrap: () => Promise.resolve(success(0)),
  })
  const parse = defineTransform<string, Date>({
    name: 'parse',
    wrap: () => Promise.resolve(success(new Date(0))),
  })
  const text = () => Promise.resolve('value')
  const chosen = () => true

  const plain = when(chosen, { use: timeout('1s') })
  expectTypeOf(plain).toEqualTypeOf<Pipeline>()
  expectTypeOf(plain.execute(user)).toEqualTypeOf<Promise<User>>()
  expectTypeOf(
    when(chosen, { use: fallback(null), otherwise: compose(fallback(false)) }),
  ).toEqualTypeOf<Pipeline<null | false>>()
  expectTypeOf(when(chosen, { use: fallback(null) }).start(user)).toEqualTypeOf<
    ExecutionHandle<User | null>
  >()

  expectTypeOf(when(chosen, { use: length, otherwise: parse })).toEqualTypeOf<
    TransformPipeline<string, number | Date>
  >()
  expectTypeOf(
    when(chosen, { use: length, otherwise: fallback(null) }).executeOutcome(text),
  ).toEqualTypeOf<Promise<ClassifiedOutcome<number | string | null>>>()
  expectTypeOf(when(chosen, { use: length }).execute(text)).toEqualTypeOf<
    Promise<number | string>
  >()
  expectTypeOf(when(chosen, { use: timeout('1s'), otherwise: length }).execute(text)).toEqualTypeOf<
    Promise<number | string>
  >()
  expectTypeOf(
    when(chosen, { use: when(chosen, { use: length }), otherwise: parse }).execute(text),
  ).toEqualTypeOf<Promise<number | string | Date>>()
  // An alternative that might be missing can pass the work's value through.
  const maybe = (enabled: boolean) => (enabled ? parse : undefined)
  const partial = (enabled: boolean) => (enabled ? { otherwise: parse } : {})
  expectTypeOf(when(chosen, { use: length, otherwise: maybe(false) }).execute(text)).toEqualTypeOf<
    Promise<number | string | Date>
  >()
  expectTypeOf(when(chosen, { use: length, ...partial(false) }).execute(text)).toEqualTypeOf<
    Promise<number | string | Date>
  >()
  // Classifiers can see values that only exist inside a branch.
  const describeLength = defineTransform<number, boolean>({
    name: 'describe',
    wrap: () => Promise.resolve(success(true)),
  })
  expectTypeOf(
    when(chosen, { use: compose(describeLength, length), otherwise: parse }),
  ).toEqualTypeOf<TransformPipeline<string, boolean | Date, string | number | boolean | Date>>()
  // @ts-expect-error A branch transforms strings.
  void when(chosen, { use: length }).execute(() => 1)
  // @ts-expect-error The transform around it accepts neither branch's number nor null.
  compose(length, when(chosen, { use: length, otherwise: fallback(null) }))
  // @ts-expect-error The predicate answers with a boolean.
  when(() => 'yes', { use: length })
  // @ts-expect-error The branches are named, so a bare policy is not accepted.
  expect(() => when(chosen, length)).toThrow(TypeError)
  // @ts-expect-error A misspelled branch is not ignored.
  when(chosen, { use: length, otherwse: parse })
})

it('requires semantics for a conditional if either branch does', () => {
  const length = defineTransform<string, number>({
    name: 'length',
    wrap: () => Promise.resolve(success(0)),
  })
  const text = () => 'value'
  const options = { semantics: readOnly() }
  const first = when(() => true, { use: retry() })
  const second = when(() => true, { use: length, otherwise: compose(retry(), fallback(null)) })
  const nested = compose(
    timeout('1s'),
    when(() => true, { use: timeout('1s'), otherwise: first }),
  )
  expectTypeOf(first.execute(text, options)).toEqualTypeOf<Promise<string>>()
  expectTypeOf(second.execute(text, options)).toEqualTypeOf<Promise<number | string | null>>()
  expectTypeOf(second.start(operation(text, readOnly()))).toEqualTypeOf<
    ExecutionHandle<number | string | null>
  >()
  expectTypeOf(nested.execute(text, options)).toEqualTypeOf<Promise<string>>()
  const invalid = () => {
    // @ts-expect-error The selected branch can repeat.
    void first.execute(text)
    // @ts-expect-error The alternative can repeat.
    void second.execute(text)
    // @ts-expect-error A nested conditional keeps the requirement.
    void nested.execute(text)
  }
  expectTypeOf(invalid).returns.toEqualTypeOf<void>()
})

it('requires exhaustion handlers to supply an error', () => {
  // @ts-expect-error Exhaustion handlers must supply an Error.
  retry({ exhaustion: () => 'unavailable' })
})

it('preserves the result type of repeated work and requires semantics', () => {
  const policy = repeat({
    until(value, context) {
      expectTypeOf(value).toEqualTypeOf<unknown>()
      expectTypeOf(context).toEqualTypeOf<ExecutionContext>()
      return Promise.resolve(true)
    },
  })
  expectTypeOf(policy).toEqualTypeOf<ExplicitExecutablePolicy>()
  const options = { semantics: readOnly() }
  expectTypeOf(policy.execute(user, options)).toEqualTypeOf<Promise<User>>()
  expectTypeOf(policy.start(operation(user, readOnly()))).toEqualTypeOf<ExecutionHandle<User>>()
  expectTypeOf(compose(fallback(null), policy).execute(user, options)).toEqualTypeOf<
    Promise<User | null>
  >()
  const invalid = () => {
    // @ts-expect-error Repetition needs explicit semantics.
    void policy.execute(user)
    // @ts-expect-error Composition keeps the requirement.
    void compose(timeout('1s'), policy).start(user)
  }
  expectTypeOf(invalid).returns.toEqualTypeOf<void>()
})

it('requires one way to stop repeating and rejects conflicting options', () => {
  const predicate = () => true
  repeat({ times: Infinity, until: predicate, interval: '1s' })
  repeat({ while: predicate, schedule: immediate() })
  repeat({ schedule: immediate().limit(2), instance: 'heartbeat' })
  // @ts-expect-error Nothing says when to stop.
  expect(() => repeat({})).toThrow(TypeError)
  // @ts-expect-error An interval never stops.
  expect(() => repeat({ interval: '1s' })).toThrow(TypeError)
  // @ts-expect-error The predicates are exclusive.
  expect(() => repeat({ while: predicate, until: predicate })).toThrow(TypeError)
  // @ts-expect-error A schedule already decides the delays.
  expect(() => repeat({ interval: '1s', schedule: immediate() })).toThrow(TypeError)
  // @ts-expect-error A predicate answers with a boolean.
  repeat({ until: () => 'yes' })
  // @ts-expect-error A misspelled option is not ignored.
  repeat({ times: 2, untl: predicate })
})

it('infers an array of collected results from the work', () => {
  const policy = repeat({ times: 2, collect: true })
  const options = { semantics: readOnly() }
  expectTypeOf(policy).toEqualTypeOf<CollectingPolicy>()
  expectTypeOf(policy.execute(user, options)).toEqualTypeOf<Promise<User[]>>()
  expectTypeOf(policy.execute(() => 1, options)).toEqualTypeOf<Promise<number[]>>()
  expectTypeOf(policy.executeOutcome(user, options)).toEqualTypeOf<
    Promise<ClassifiedOutcome<User[]>>
  >()
  expectTypeOf(policy.start(operation(user, readOnly()))).toEqualTypeOf<ExecutionHandle<User[]>>()
  const recent = repeat({ times: Infinity, collect: { limit: 2 } })
  expectTypeOf(recent.execute(user, options)).toEqualTypeOf<Promise<User[]>>()
  // Classifiers see each result and the array.
  void policy.execute(() => 1, {
    ...options,
    classifiers: [
      (outcome) => {
        if (outcome.kind === 'success')
          expectTypeOf(outcome.value).toEqualTypeOf<number | number[]>()
        return undefined
      },
    ],
  })
  const invalid = () => {
    // @ts-expect-error Repetition needs explicit semantics.
    void policy.execute(user)
    // @ts-expect-error Observation options do not replace them.
    void policy.start(user, { name: 'read' })
    // @ts-expect-error Composition keeps the requirement.
    void compose(timeout('1s'), policy).executeOutcome(user)
  }
  expectTypeOf(invalid).returns.toEqualTypeOf<void>()
})

it('checks the stated type of collected results in a pipeline', () => {
  const options = { semantics: readOnly() }
  const users = repeat<User>({ times: 2, collect: true })
  const pipeline = compose(fallback(null), users, timeout('1s'))
  expectTypeOf(pipeline.execute(user, options)).toEqualTypeOf<Promise<User[] | null>>()
  expectTypeOf(compose(users).start(user, options)).toEqualTypeOf<ExecutionHandle<User[]>>()
  const nested = compose(repeat<User[]>({ times: 2, collect: true }), users)
  expectTypeOf(nested.execute(user, options)).toEqualTypeOf<Promise<User[][]>>()
  // The type of the work is unknown when the pipeline is built.
  const unstated = compose(repeat({ times: 2, collect: true }))
  expectTypeOf(unstated.execute(user, options)).toEqualTypeOf<Promise<unknown[]>>()
  const chosen = when(() => true, { use: users })
  expectTypeOf(chosen.execute(user, options)).toEqualTypeOf<Promise<User[] | User>>()
  // Inline work can read its context.
  const numbers = repeat<number>({ times: 2, collect: true })
  expectTypeOf(numbers.execute(({ attempt }) => attempt.number, options)).toEqualTypeOf<
    Promise<number[]>
  >()
  // Direct execution keeps a more specific type than the stated one.
  const admin = () => ({ name: 'Ada', admin: true })
  expectTypeOf(users.execute(admin, options)).toEqualTypeOf<
    Promise<{ name: string; admin: boolean }[]>
  >()
  const invalid = () => {
    // @ts-expect-error The work returns a number.
    void users.execute(() => 1, options)
    // @ts-expect-error The work returns a number.
    void pipeline.execute(() => 1, options)
    // @ts-expect-error The collected results can include null.
    compose(users, fallback(null))
  }
  expectTypeOf(invalid).returns.toEqualTypeOf<void>()
})

it('requires collection to be bounded', () => {
  const until = () => true
  // @ts-expect-error Collecting every result needs a count.
  expect(() => repeat({ until, collect: true })).toThrow(TypeError)
  // @ts-expect-error A collection limit does not say when to stop.
  expect(() => repeat({ collect: { limit: 2 } })).toThrow(TypeError)
  // @ts-expect-error Collection is either on or absent.
  expect(() => repeat({ times: 2, collect: false })).toThrow(TypeError)
  // @ts-expect-error The predicates are exclusive.
  expect(() => repeat({ times: 2, while: until, until, collect: true })).toThrow(TypeError)
})

it('types the payload of repeat events', () => {
  const observer: LifecycleObserver<RepeatEvent> = {
    types: ['policy.custom.repeat.scheduled'],
    onEvent(event) {
      if (event.type === 'policy.custom.repeat.scheduled')
        expectTypeOf(event.payload.delay).toEqualTypeOf<Duration>()
      expectTypeOf(event.payload.calls).toEqualTypeOf<number>()
    },
  }
  expectTypeOf(observer).toExtend<LifecycleObserver<RepeatEvent>>()
})

it('preserves the result type of polled work and requires a condition and semantics', () => {
  const policy = poll({
    until(value, context) {
      expectTypeOf(value).toEqualTypeOf<unknown>()
      expectTypeOf(context).toEqualTypeOf<ExecutionContext>()
      return Promise.resolve(true)
    },
  })
  expectTypeOf(policy).toEqualTypeOf<ExplicitExecutablePolicy>()
  expectTypeOf(policy.execute(user, { semantics: readOnly() })).toEqualTypeOf<Promise<User>>()
  expectTypeOf(policy.start(operation(user, readOnly()))).toEqualTypeOf<ExecutionHandle<User>>()
  const until = () => true
  poll({ until, schedule: immediate(), maxObservations: Infinity, instance: 'job' })
  const invalid = () => {
    // @ts-expect-error Polling needs explicit semantics.
    void policy.execute(user)
    // @ts-expect-error Composition keeps the requirement.
    void compose(timeout('1s'), policy).start(user)
  }
  expectTypeOf(invalid).returns.toEqualTypeOf<void>()
  // @ts-expect-error Polling needs a condition.
  expect(() => poll({ maxObservations: 2 })).toThrow(TypeError)
  // @ts-expect-error A schedule already decides the delays.
  expect(() => poll({ until, interval: '1s', schedule: immediate() })).toThrow(TypeError)
  // @ts-expect-error A condition answers with a boolean.
  poll({ until: () => 'yes' })
  // @ts-expect-error A misspelled option is not ignored.
  poll({ until, times: 2 })
})

it('types the payload of poll events', () => {
  const observer: LifecycleObserver<PollEvent> = {
    types: ['policy.custom.poll.scheduled', 'policy.custom.poll.exhausted'],
    onEvent(event) {
      if (event.type === 'policy.custom.poll.scheduled')
        expectTypeOf(event.payload.delay).toEqualTypeOf<Duration>()
      expectTypeOf(event.payload.observations).toEqualTypeOf<number>()
    },
  }
  expectTypeOf(observer).toExtend<LifecycleObserver<PollEvent>>()
})

it('passes and returns the resolved accumulator even with an explicit promise type', () => {
  const policy = repeat<number, Promise<number>>({
    times: 2,
    reduce: {
      initial: () => Promise.resolve(0),
      step(total, value) {
        expectTypeOf(total).toEqualTypeOf<number>()
        return Promise.resolve(total + value)
      },
    },
  })
  expectTypeOf(policy.start(operation(() => 1, readOnly()))).toEqualTypeOf<
    ExecutionHandle<number>
  >()
})

it('infers results and requires semantics through every kind of policy', () => {
  const summarize = repeat<User, string>({
    times: 2,
    reduce: { initial: () => '', step: (names, { name }) => names + name },
  })
  const pipeline = compose(
    deadline('10s'),
    fallback(null),
    when(() => true, {
      use: compose(summarize, retry(), timeout('2s')),
      otherwise: compose(fallback(false), poll({ until: () => true })),
    }),
  ).observe()
  type Result = string | User | false | null
  const options = { semantics: readOnly() }
  expectTypeOf(pipeline.execute(user, options)).toEqualTypeOf<Promise<Result>>()
  expectTypeOf(pipeline.executeOutcome(user, options)).toEqualTypeOf<
    Promise<ClassifiedOutcome<Result>>
  >()
  expectTypeOf(pipeline.start(operation(user, readOnly()))).toEqualTypeOf<ExecutionHandle<Result>>()
  const invalid = () => {
    // @ts-expect-error Both branches can repeat.
    void pipeline.execute(user)
    // @ts-expect-error Outcome execution has the same requirement.
    void pipeline.executeOutcome(user, { name: 'read' })
    // @ts-expect-error So does starting work.
    void pipeline.start(user)
    // @ts-expect-error The reducer reads users.
    void pipeline.execute(() => 1, options)
  }
  expectTypeOf(invalid).returns.toEqualTypeOf<void>()
})

it('narrows a timeout to the last outcome of the retry or poll that it ended', () => {
  const describe = (error: unknown) => {
    if (!RepetitionTimeoutError.is(error)) return undefined
    expectTypeOf(error).toEqualTypeOf<RepetitionTimeoutError>()
    expectTypeOf(error.lastOutcome).toEqualTypeOf<Outcome<unknown>>()
    const { lastOutcome } = error
    expectTypeOf(lastOutcome).not.toHaveProperty('value')
    return lastOutcome.kind === 'success' ? lastOutcome.value : lastOutcome.error
  }
  expect(describe(new RepetitionTimeoutError({ lastOutcome: success(1) }))).toBe(1)
})
