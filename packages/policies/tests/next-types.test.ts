import {
  custom,
  policy,
  timeout,
  type Policy,
  type StartedCall,
  type WorkContext,
  type WrappedFunction,
} from '@resiliencejs/policies/next'
import { Deadline } from '@resiliencejs/time'
import { expect, expectTypeOf, it } from 'vitest'

const list = policy(timeout('30s'), policy(timeout('10s')))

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
  custom(async (next, { operation, preventRetry }) => {
    expectTypeOf(operation).toEqualTypeOf<object>()
    expectTypeOf(preventRetry).toEqualTypeOf<() => void>()
    const { stopped } = next.start()
    const end = await stopped
    return end.status === 'fulfilled' ? end.value : next()
  })
  // @ts-expect-error a step cannot know what other work returns
  custom(() => 'other')
})
