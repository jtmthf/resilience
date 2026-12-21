import { expect, expectTypeOf, it } from 'vitest'
import { Deadline, Duration } from '@resilience/time'
import { createVirtualClock } from '@resilience/time/testing'
import {
  type CancellationError,
  createCancellationScope,
  type DeadlineExceededError,
  type ScopeDisposedError,
  withCancellationScope,
  type CancellationScope,
  type CancellationScopeOptions,
} from '../src/index.js'

export function rejectedUsage(scope: CancellationScope): void {
  // @ts-expect-error parents are scopes, not signals
  createCancellationScope({ parent: scope.signal })
  // @ts-expect-error external cancellation takes a native AbortSignal
  createCancellationScope({ signal: scope })
  // @ts-expect-error the signal is read-only
  scope.signal = new AbortController().signal
  // @ts-expect-error the callback is required
  void withCancellationScope({ parent: scope })
}

it('exposes native signals, disposal and stable codes', () => {
  using scope = createCancellationScope()
  expectTypeOf(scope).toEqualTypeOf<CancellationScope>()
  expectTypeOf(scope.signal).toEqualTypeOf<AbortSignal>()
  expectTypeOf(scope.deadline).toEqualTypeOf<Deadline>()
  expectTypeOf(scope).toExtend<Disposable>()
  expectTypeOf<CancellationError['code']>().toEqualTypeOf<'ERR_CANCELLED'>()
  expectTypeOf<DeadlineExceededError['code']>().toEqualTypeOf<'ERR_DEADLINE_EXCEEDED'>()
  expectTypeOf<ScopeDisposedError['code']>().toEqualTypeOf<'ERR_SCOPE_DISPOSED'>()
})

it('awaits synchronous and asynchronous callback results', async () => {
  const synchronous = withCancellationScope(() => 1)
  const asynchronous = withCancellationScope(async () => 'one')
  expectTypeOf(synchronous).toEqualTypeOf<Promise<number>>()
  expectTypeOf(asynchronous).toEqualTypeOf<Promise<string>>()
  expect(await Promise.all([synchronous, asynchronous])).toEqual([1, 'one'])
})

it('accepts a deadline and a compatible time source', () => {
  const clock = createVirtualClock()
  const deadline = Deadline.after(Duration.seconds(1), clock)
  const options: CancellationScopeOptions = {
    deadline,
    time: clock,
  }
  expectTypeOf(clock).toExtend<NonNullable<CancellationScopeOptions['time']>>()
  expect(createCancellationScope(options).deadline).toBe(deadline)
})

it('rejects a parent that is not a scope', () => {
  const scope = createCancellationScope()
  const lookalike: CancellationScope = {
    signal: scope.signal,
    deadline: Deadline.never,
    cancel() {},
    dispose() {},
    [Symbol.dispose]() {},
  }
  expect(() => createCancellationScope({ parent: lookalike })).toThrow(TypeError)
})
