import { afterEach, expect, it, vi } from 'vitest'
import {
  createCancellationScope,
  ScopeDisposedError,
  withCancellationScope,
  type CancellationScope,
} from '../src/index.js'

afterEach(() => vi.restoreAllMocks())

it('returns the result and disposes only after an asynchronous callback settles', async () => {
  const result = { value: 1 }
  let finish = (_value: typeof result) => {}
  const work = new Promise<typeof result>((resolve) => {
    finish = resolve
  })
  let scope: CancellationScope | undefined
  const pending = withCancellationScope((current) => {
    scope = current
    return work
  })
  await Promise.resolve()
  expect(scope?.signal.aborted).toBe(false)
  finish(result)
  await expect(pending).resolves.toBe(result)
  expect(scope?.signal.reason).toBeInstanceOf(ScopeDisposedError)
})

it.each([
  [
    'throws',
    () => {
      throw false
    },
  ],
  ['rejects', () => Promise.reject(false)],
])('preserves the failure and disposes when the callback %s', async (_name, fail) => {
  let signal: AbortSignal | undefined
  const pending = withCancellationScope((scope) => {
    signal = scope.signal
    return fail()
  })
  await expect(pending).rejects.toBe(false)
  expect(signal?.reason).toBeInstanceOf(ScopeDisposedError)
})

it('keeps the callback result when the scope is cancelled first', async () => {
  let signal: AbortSignal | undefined
  await expect(
    withCancellationScope((scope) => {
      signal = scope.signal
      scope.cancel('stop')
      return 'finished'
    }),
  ).resolves.toBe('finished')
  expect(signal?.reason).toBe('stop')
})

it('skips the callback when an input is already cancelled', async () => {
  const callback = vi.fn()
  const parent = createCancellationScope()
  parent.cancel(0)
  await expect(
    withCancellationScope(callback, { parent, signal: AbortSignal.abort('external') }),
  ).rejects.toBe(0)
  await expect(
    withCancellationScope(callback, { signal: AbortSignal.abort('external') }),
  ).rejects.toBe('external')
  parent.dispose()
  await expect(withCancellationScope(callback, { parent })).rejects.toBeInstanceOf(
    ScopeDisposedError,
  )
  expect(callback).not.toHaveBeenCalled()
})

it('cancels attached work left behind without waiting for it', async () => {
  let child: CancellationScope | undefined
  await withCancellationScope((scope) => {
    child = createCancellationScope({ parent: scope })
    void new Promise(() => {})
  })
  expect(child?.signal.reason).toBeInstanceOf(ScopeDisposedError)
})

it('isolates concurrent scopes that share a parent and an external signal', async () => {
  const external = new AbortController()
  const subscribe = vi.spyOn(external.signal, 'addEventListener')
  const unsubscribe = vi.spyOn(external.signal, 'removeEventListener')
  const timer = vi.spyOn(globalThis, 'setTimeout')
  const parent = createCancellationScope()
  const reason = { stopped: true }
  const signals: AbortSignal[] = []
  const work = Array.from({ length: 1_000 }, (_, index) =>
    withCancellationScope(
      (scope) => {
        signals.push(scope.signal)
        if (index % 4 === 0) return index
        if (index % 4 === 1) throw index
        if (index % 4 === 2) scope.cancel(index)
        return new Promise((_resolve, reject) => {
          const stop = () => reject(scope.signal.reason)
          if (scope.signal.aborted) stop()
          else scope.signal.addEventListener('abort', stop)
        })
      },
      { parent, signal: external.signal },
    ),
  )
  const settled = Promise.allSettled(work)
  await Promise.resolve()
  external.abort(reason)
  const results = await settled
  results.forEach((result, index) => {
    const outcome = result.status === 'fulfilled' ? result.value : result.reason
    expect(result.status).toBe(index % 4 === 0 ? 'fulfilled' : 'rejected')
    expect(outcome).toBe(index % 4 === 3 ? reason : index)
  })
  expect(signals).toHaveLength(1_000)
  expect(signals.every((signal) => signal.aborted)).toBe(true)
  expect(parent.signal.aborted).toBe(false)
  expect(unsubscribe).toHaveBeenCalledTimes(subscribe.mock.calls.length)
  expect(timer).not.toHaveBeenCalled()
})
