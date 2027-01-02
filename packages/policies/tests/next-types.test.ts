import {
  allErrors,
  custom,
  policy,
  retry,
  timeout,
  type Policy,
  type RetryOptions,
  type StartedCall,
  type WorkContext,
  type WrappedFunction,
} from '@resiliencejs/policies/next'
import { exponential, fixed, fullJitter } from '@resiliencejs/schedule'
import { Deadline, Duration } from '@resiliencejs/time'
import { expect, expectTypeOf, it } from 'vitest'

const list = policy(timeout('30s'), policy(retry(), timeout('10s')))

it('infers the inputs and the result of an inline callback', () => {
  const load = list.wrap(async ({ signal }, id: string) =>
    Promise.resolve({ id, aborted: signal.aborted }),
  )
  interface Loaded {
    id: string
    aborted: boolean
  }
  expectTypeOf(load).toEqualTypeOf<WrappedFunction<[id: string], Loaded>>()
  expectTypeOf(load('a')).toEqualTypeOf<Promise<Loaded>>()
  expectTypeOf(load.start('a')).toEqualTypeOf<StartedCall<Loaded>>()
  expectTypeOf(load.start('a').stopped).toEqualTypeOf<Promise<PromiseSettledResult<Loaded>>>()
  const count = list.wrap((_context, retries?: number) => retries)
  expectTypeOf(count).parameters.toEqualTypeOf<[retries?: number | undefined]>()
  // @ts-expect-error the id is missing
  void load()
  // @ts-expect-error the id must be a string
  void load.start(1)
})

it('infers what work returns now, later or only sometimes', () => {
  expectTypeOf(list.run(() => 1)).toEqualTypeOf<Promise<number>>()
  expectTypeOf(list.run(() => Promise.resolve('a'))).toEqualTypeOf<Promise<string>>()
  const sometimes = (now: boolean): number | Promise<string> => (now ? 1 : Promise.resolve('a'))
  expectTypeOf(list.run(() => sometimes(true))).toEqualTypeOf<Promise<number | string>>()
  void list.run((context) => expectTypeOf(context).toEqualTypeOf<WorkContext>())
  void list.run(({ signal }) => expectTypeOf(signal).toEqualTypeOf<AbortSignal>())
})

it('accepts a limit that can be missing only from a function', () => {
  expectTypeOf(timeout(() => Deadline.never.remaining())).toEqualTypeOf<Policy>()
  // @ts-expect-error a fixed limit has to be there
  expect(() => timeout(undefined)).toThrow(TypeError)
})

it('keeps a step to the result of the work', () => {
  custom(async (next, { operation, preventRetry, takeRetry }) => {
    expectTypeOf(takeRetry).toEqualTypeOf<() => boolean>()
    expectTypeOf(operation).toEqualTypeOf<object>()
    expectTypeOf(preventRetry).toEqualTypeOf<() => void>()
    const { stopped } = next.start()
    const end = await stopped
    return end.status === 'fulfilled' ? end.value : next()
  })
  // @ts-expect-error a step cannot know what other work returns
  custom(() => 'other')
})

it('infers what the inline callbacks of a retry receive', () => {
  const again = retry({
    retries: Infinity,
    delay(error, attempt) {
      expectTypeOf(error).toEqualTypeOf<unknown>()
      expectTypeOf(attempt).toEqualTypeOf<number>()
      return '1s'
    },
    shouldRetry: (error) => {
      expectTypeOf(error).toEqualTypeOf<unknown>()
      return Promise.resolve(true)
    },
    overlap: false,
  })
  expectTypeOf(again).toEqualTypeOf<Policy>()
  expectTypeOf(again.run(() => 1)).toEqualTypeOf<Promise<number>>()
  const load = again.wrap(({ signal }, id: string) => [id, signal.aborted] as const, {
    retry: false,
  })
  expectTypeOf(load).parameters.toEqualTypeOf<[id: string]>()
  retry({ delay: Duration.seconds(1) })
  retry({ delay: exponential('1s').jittered(fullJitter()) })
  // @ts-expect-error a schedule cannot expect errors of one type
  retry({ delay: fixed('1s').while<string>(({ input }) => input.length > 0) })
  // @ts-expect-error a policy decides how often to retry, so a call can only turn it off
  void again.run(() => 1, { retry: true })
  // @ts-expect-error tries can overlap or not, without a limit on how many do
  retry({ overlap: 2 })
  // @ts-expect-error every retry has a delay, and shouldRetry decides whether there is one
  retry({ delay: () => undefined })
})

it('infers what a retry throws from an inline callback', () => {
  class CatalogError extends Error {
    tries = 0
  }
  const first = retry({
    throws(soFar, error) {
      expectTypeOf(soFar).toEqualTypeOf<unknown>()
      expectTypeOf(error).toEqualTypeOf<unknown>()
      return soFar ?? error
    },
  })
  expectTypeOf(first).toEqualTypeOf<Policy>()
  expectTypeOf(first.run(() => 1)).toEqualTypeOf<Promise<number>>()
  retry({ throws: (_, error) => new CatalogError('down', { cause: error }) })
  retry({
    throws(soFar: CatalogError | undefined, error) {
      expectTypeOf(error).toEqualTypeOf<unknown>()
      const catalog = soFar ?? new CatalogError('down')
      catalog.tries += 1
      return catalog
    },
  })
  retry({ throws: allErrors() })
  const options: RetryOptions<AggregateError> = { retries: 1, throws: allErrors({ keep: 2 }) }
  retry(options)
  // @ts-expect-error the next call would receive the text
  retry({ throws: (soFar: CatalogError | undefined) => soFar?.message ?? 'down' })
})
