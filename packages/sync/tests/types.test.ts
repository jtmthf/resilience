import { expect, expectTypeOf, it } from 'vitest'
import { Deferred } from '../src/index.js'

export function rejectedUsage(deferred: Deferred<string>): void {
  // @ts-expect-error a string slot does not accept a number
  deferred.resolve(1)
  // @ts-expect-error the promise is read-only
  deferred.promise = Promise.resolve('other')
  // @ts-expect-error the resolved flag is read-only
  deferred.resolved = true
  // @ts-expect-error resolve requires a value
  deferred.resolve()
  // @ts-expect-error a promise must resolve to the slot type
  deferred.resolve(Promise.resolve(1))
}

it('exposes a native promise, read-only state and boolean settlement results', () => {
  const deferred = new Deferred<number>()
  expect(deferred).toBeInstanceOf(Deferred)
  expect(deferred.promise).toBeInstanceOf(Promise)
  expectTypeOf(deferred.promise).toEqualTypeOf<Promise<number>>()
  expectTypeOf(deferred.resolved).toEqualTypeOf<boolean>()
  expectTypeOf<Deferred<number>['resolve']>()
    .parameter(0)
    .toEqualTypeOf<number | PromiseLike<number>>()
  expectTypeOf<Deferred<number>['resolve']>().returns.toEqualTypeOf<boolean>()
  expectTypeOf<Deferred<number>['reject']>().parameter(0).toEqualTypeOf<unknown>()
  expectTypeOf<Deferred<number>['reject']>().returns.toEqualTypeOf<boolean>()
  expectTypeOf(deferred).not.toHaveProperty('then')
})

it('allows a valueless resolution for a void slot and accepts a pending promise', () => {
  const empty = new Deferred<void>()
  const pending = new Deferred<string>()
  expect(empty.resolve()).toBe(true)
  expect(pending.resolve(Promise.resolve('value'))).toBe(true)
  expectTypeOf(empty.promise).toEqualTypeOf<Promise<void>>()
  expectTypeOf(pending.promise).toEqualTypeOf<Promise<string>>()
})

it('infers the slot type from the type argument', () => {
  const deferred = new Deferred<{ readonly value: number }>()
  expectTypeOf(deferred.promise).toEqualTypeOf<Promise<{ readonly value: number }>>()
  expectTypeOf<Deferred<{ readonly value: number }>['resolve']>()
    .parameter(0)
    .toEqualTypeOf<{ readonly value: number } | PromiseLike<{ readonly value: number }>>()
  expect(deferred.resolve({ value: 1 })).toBe(true)
})
