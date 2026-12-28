import {
  compose,
  deadline,
  definePolicy,
  defineTransform,
  fallback,
  operation,
  readOnly,
  repeat,
  retry,
  success,
  timeout,
  type AttemptContext,
  type Outcome,
} from '@resiliencejs/core'
import { err, errAsync, ok, okAsync, type Result, type ResultAsync } from 'neverthrow'
import { expectTypeOf, it } from 'vitest'
import {
  executeResult,
  type ExhaustedError,
  type TimedOutError,
  type UnsafeToRepeatError,
} from '../src/index.js'

type User = { name: string }
type Problem = 'busy' | 'missing'
type Failed<E> = E | ExhaustedError<E> | UnsafeToRepeatError<E> | TimedOutError<E>
type Returns<T, E> = Promise<Result<T, Failed<E>>>

const load = (): Result<User, Problem> => ok({ name: 'Ada' })
const loadAsync = (): ResultAsync<User, Problem> => okAsync({ name: 'Ada' })
const loadLater = (): Promise<Result<User, Problem>> => Promise.resolve(ok({ name: 'Ada' }))
const retryable = (problem: Problem) => problem === 'busy'
const semantics = readOnly()

it('infers the value and the errors from each form of work', () => {
  const pipeline = timeout('1s')
  expectTypeOf(executeResult(load, { pipeline, retryable })).toEqualTypeOf<Returns<User, Problem>>()
  expectTypeOf(executeResult(loadAsync, { pipeline, retryable })).toEqualTypeOf<
    Returns<User, Problem>
  >()
  expectTypeOf(executeResult(loadLater, { pipeline, retryable })).toEqualTypeOf<
    Returns<User, Problem>
  >()
  expectTypeOf(
    executeResult(operation(loadAsync, semantics), { pipeline: retry(), retryable }),
  ).toEqualTypeOf<Returns<User, Problem>>()
})

it('infers inline work that returns several results', () => {
  const result = executeResult(
    async (context) => {
      expectTypeOf(context).toEqualTypeOf<AttemptContext>()
      await Promise.resolve()
      return context.attempt.number > 1 ? ok(1) : err('busy' as const)
    },
    {
      pipeline: compose(deadline('1s'), retry()),
      semantics,
      retryable(error) {
        expectTypeOf(error).toEqualTypeOf<'busy'>()
        return true
      },
    },
  )
  expectTypeOf(result).toEqualTypeOf<Returns<number, 'busy'>>()
  void executeResult(() => errAsync(404), {
    pipeline: timeout('1s'),
    retryable: (status) => {
      expectTypeOf(status).toEqualTypeOf<number>()
      return false
    },
  })
})

it('accepts a predicate declared elsewhere for work that reads its context', () => {
  const read = (_signal: unknown) => loadAsync()
  const result = executeResult(({ signal }) => read(signal), {
    pipeline: timeout('1s'),
    retryable,
  })
  expectTypeOf(result).toEqualTypeOf<Returns<User, Problem>>()
  void executeResult(({ signal }) => read(signal), {
    pipeline: timeout('1s'),
    // @ts-expect-error The predicate must accept every error.
    retryable: (problem: 'busy') => problem === 'busy',
  })
})

it('adds values that policies supply and follows transforms', () => {
  const pipeline = compose(fallback(null), retry())
  expectTypeOf(executeResult(load, { pipeline, retryable, semantics })).toEqualTypeOf<
    Returns<User | null, Problem>
  >()
  expectTypeOf(executeResult(load, { pipeline: fallback(null), retryable })).toEqualTypeOf<
    Returns<User | null, Problem>
  >()
  const plain = definePolicy({ name: 'plain', wrap: (_context, next) => next() })
  expectTypeOf(executeResult(load, { pipeline: plain, retryable })).toEqualTypeOf<
    Returns<User, Problem>
  >()
  const nameOf = defineTransform<User, string>({
    name: 'name',
    wrap: async (_context, next) => {
      const outcome = await next()
      return outcome.kind === 'success' ? success(outcome.value.name) : outcome
    },
  })
  expectTypeOf(executeResult(load, { pipeline: nameOf, retryable })).toEqualTypeOf<
    Returns<string, Problem>
  >()
  expectTypeOf(executeResult(load, { pipeline: compose(nameOf), retryable })).toEqualTypeOf<
    Returns<string, Problem>
  >()
  const collect = repeat({ times: 2, collect: true })
  expectTypeOf(executeResult(load, { pipeline: collect, retryable, semantics })).toEqualTypeOf<
    Returns<User[], Problem>
  >()
  // @ts-expect-error The transform needs a user.
  void executeResult(() => ok(1), { pipeline: nameOf, retryable: () => false }).catch(() => {})
})

it('shows classifiers the values inside the results', () => {
  void executeResult(load, {
    pipeline: fallback(null),
    retryable,
    classifiers: [
      (outcome) => {
        expectTypeOf(outcome).toEqualTypeOf<Outcome<User | null>>()
        return undefined
      },
    ],
  })
})

it('requires retryable, and semantics whenever core does', async () => {
  // @ts-expect-error The caller must say which errs are retryable.
  await executeResult(load, { pipeline: timeout('1s') }).catch(() => {})
  // @ts-expect-error Retry needs semantics.
  await executeResult(load, { pipeline: retry(), retryable }).catch(() => {})
  const composed = compose(deadline('1s'), retry())
  // @ts-expect-error So does a pipeline that contains it.
  await executeResult(load, { pipeline: composed, retryable }).catch(() => {})
  // @ts-expect-error An undefined declaration is not enough.
  await executeResult(load, { pipeline: retry(), retryable, semantics: undefined }).catch(() => {})
  const either = Math.random() > 2 ? retry() : timeout('1s')
  // @ts-expect-error Either policy could run.
  await executeResult(load, { pipeline: either, retryable }).catch(() => {})
  // @ts-expect-error Work must return a Result.
  await executeResult(() => 1, { pipeline: timeout('1s'), retryable: () => false }).catch(() => {})
})
