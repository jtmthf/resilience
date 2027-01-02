import { expect, it } from '@fixture/test-runner'
import {
  allErrors,
  custom,
  fallback,
  policy,
  retry,
  timeout,
  TimeoutError,
} from '@resiliencejs/policies/next'
import { caught, withVirtualTime } from './virtual-time.js'

it('lets recovery outlast an inner timeout and skips recovery at an outer timeout', async () => {
  await withVirtualTime(async (time) => {
    const seen: unknown[] = []
    const recover = fallback((error, { signal }) => {
      seen.push(error, signal.aborted)
      return time.sleep(20, 'cached')
    })
    const work = () => time.sleep(30, 'fresh')
    const outside = policy(recover, timeout('5ms')).run(work)
    await time.advance(25)
    expect(await outside).toBe('cached')
    expect(TimeoutError.is(seen[0])).toBe(true)
    expect(seen[1]).toBe(false)

    const inside = caught(policy(timeout('5ms'), recover).run(work))
    await time.advance(5)
    expect(TimeoutError.is(await inside)).toBe(true)
    expect(seen).toHaveLength(2)
  })
})

it('recovers after retry exhaustion or on the first failed try, according to order', async () => {
  await withVirtualTime(async (time) => {
    const errors = [new Error('first'), new Error('last')]
    let calls = 0
    const work = () => Promise.reject(errors[calls++])
    const again = retry({ retries: 1, delay: '5ms' })
    const recover = fallback((error) => time.sleep(10, error))

    const outside = policy(recover, again).run(work)
    await time.advance(15)
    expect(await outside).toBe(errors[1])
    expect(calls).toBe(2)

    calls = 0
    const inside = policy(again, recover).run(work)
    await time.advance(10)
    expect(await inside).toBe(errors[0])
    expect(calls).toBe(1)
  })
})

it('recovers from the errors selected by the retry inside it', async () => {
  await withVirtualTime(async (time) => {
    const failures = [new Error('first'), new Error('last')]
    let calls = 0
    const recover = fallback((error) => error)
    const result = policy(recover, retry({ retries: 1, delay: '5ms', throws: allErrors() })).run(
      () => Promise.reject(failures[calls++]),
    )
    await time.advance(5)
    const recovered = await result
    if (!(recovered instanceof AggregateError)) throw new Error('Expected an aggregate')
    expect(recovered.errors).toEqual(failures)
    expect(calls).toBe(2)
  })
})

it('lets a custom step see a recovered result and fallback see a custom step failure', async () => {
  await withVirtualTime(async (time) => {
    const error = new Error('step failed')
    const seen: unknown[] = []
    const step = custom(async (next) => {
      seen.push(await next())
      throw error
    })
    const recover = fallback((reason) => time.sleep(5, { reason }))

    const outside = policy(recover, step).run(() => 'fresh')
    await time.advance(5)
    expect(await outside).toEqual({ reason: error })

    const inside = caught(
      policy(step, recover).run(() => {
        throw error
      }),
    )
    await time.advance(5)
    expect(await inside).toBe(error)
    expect(seen).toEqual(['fresh', { reason: error }])
  })
})

it('returns a constant, including a function, and lets successful work pass through', async () => {
  const value = () => 'cached'
  const error = new Error('offline')
  const fail = () => {
    throw error
  }
  expect(await fallback(() => value).run(fail)).toBe(value)
  expect(await fallback(() => null).run(fail)).toBe(null)
  expect(await fallback(fail).run(() => ({ error }))).toEqual({ error })
})

it('can select errors and preserves a thrown or rejected provider error', async () => {
  const offline = new Error('offline')
  const denied = new Error('denied')
  const cacheFailure = new Error('cache failed')
  const recover = fallback((error) => {
    if (error !== offline) throw error
    return Promise.reject(cacheFailure)
  })
  expect(await caught(recover.run(() => Promise.reject(offline)))).toBe(cacheFailure)
  expect(await caught(recover.run(() => Promise.reject(denied)))).toBe(denied)
})

it('skips recovery on caller cancellation, including before entry', async () => {
  const controller = new AbortController()
  const reason = new Error('cancelled')
  let calls = 0
  const recover = fallback(() => ++calls)
  const work = Promise.withResolvers<number>()
  const running = caught(recover.run(() => work.promise, { signal: controller.signal }))
  controller.abort(reason)
  work.reject(new Error('late failure'))
  expect(await running).toBe(reason)
  expect(await caught(recover.run(() => ++calls, { signal: controller.signal }))).toBe(reason)
  expect(calls).toBe(0)
})

it('counts recovery as outstanding work when an enclosing timeout expires', async () => {
  await withVirtualTime(async (time) => {
    let recoverySignal: AbortSignal | undefined
    const recover = fallback((_error, { signal }) => {
      recoverySignal = signal
      return time.sleep(10, 'cached')
    })
    const call = policy(timeout('5ms'), recover)
      .wrap(() => Promise.reject(new Error('offline')))
      .start()
    let stopped = false
    void call.stopped.then(() => {
      stopped = true
    })
    await time.advance(5)
    const reason = await caught(call.result)
    expect(TimeoutError.is(reason)).toBe(true)
    expect(recoverySignal?.reason).toBe(reason)
    expect(stopped).toBe(false)
    await time.advance(5)
    expect(await call.stopped).toEqual({ status: 'fulfilled', value: 'cached' })
  })
})

it('keeps tracking inner work after recovery answers an inner timeout', async () => {
  await withVirtualTime(async (time) => {
    const call = policy(
      fallback(() => 'cached'),
      timeout('5ms'),
    )
      .wrap(() => time.sleep(10, 'fresh'))
      .start()
    let stopped = false
    void call.stopped.then(() => {
      stopped = true
    })
    await time.advance(5)
    expect(await call.result).toBe('cached')
    expect(stopped).toBe(false)
    await time.advance(5)
    expect(await call.stopped).toEqual({ status: 'fulfilled', value: 'cached' })
  })
})

it('passes a late success to retry when recovery rethrows the inner timeout', async () => {
  await withVirtualTime(async (time) => {
    const recover = fallback((error) => {
      throw error
    })
    const list = policy(retry({ retries: 1, delay: '30ms' }), recover, timeout('5ms'))
    let calls = 0
    const result = list.run(() => {
      calls += 1
      return time.sleep(10, 'fresh')
    })
    const outcome = result.catch((error: unknown) => error)
    await time.advance(50)
    expect(await outcome).toBe('fresh')
    expect(calls).toBe(1)
  })
})

it('keeps a recovery failure even if the timed-out work later succeeds', async () => {
  await withVirtualTime(async (time) => {
    const cacheFailure = new Error('cache unavailable')
    const recover = fallback(() => Promise.reject(cacheFailure))
    const call = policy(recover, timeout('5ms'))
      .wrap(() => time.sleep(10, 'fresh'))
      .start()
    await time.advance(10)
    expect(await caught(call.result)).toBe(cacheFailure)
    expect(await call.stopped).toEqual({ status: 'rejected', reason: cacheFailure })
  })
})
