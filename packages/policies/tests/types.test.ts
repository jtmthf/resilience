import {
  compose,
  definePolicy,
  defineTransform,
  success,
  type ClassifiedOutcome,
  type ExecutionHandle,
  type Pipeline,
  type TransformPipeline,
} from '@resilience/execution'
import { expect, expectTypeOf, it } from 'vitest'
import { timeout } from '../src/index.js'

it('infers the result of direct execution', () => {
  const limited = timeout('1s')
  const work = () => Promise.resolve({ name: 'Ada' })
  type User = { name: string }
  expectTypeOf(limited.execute(work)).toEqualTypeOf<Promise<User>>()
  expectTypeOf(limited.executeOutcome(work)).toEqualTypeOf<Promise<ClassifiedOutcome<User>>>()
  expectTypeOf(limited.start(work)).toEqualTypeOf<ExecutionHandle<User>>()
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
  expectTypeOf(compose(timeout('1s'), plain)).toEqualTypeOf<Pipeline>()
  expectTypeOf(compose(timeout('1s'), measuring, timeout('1s'))).toEqualTypeOf<
    TransformPipeline<string, number>
  >()
})

it('rejects invalid configuration', () => {
  // @ts-expect-error a bare number has no unit
  expect(() => timeout(1000)).toThrow(TypeError)
  // @ts-expect-error an instance is a string
  expect(() => timeout('1s', { instance: 1 })).toThrow(TypeError)
})
