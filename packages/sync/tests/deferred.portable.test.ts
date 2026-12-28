import { describe, expect, it } from '@fixture/test-runner'
import { Deferred } from '../src/index.js'

describe('Deferred', () => {
  it('exposes a native promise and a read-only state without becoming thenable', async () => {
    const deferred = new Deferred<number>()
    expect(deferred.promise).toBeInstanceOf(Promise)
    expect(deferred.resolved).toBe(false)
    expect('then' in deferred).toBe(false)
    expect(Reflect.get(deferred, 'then')).toBeUndefined()
    expect(Reflect.set(deferred, 'promise', Promise.resolve(1))).toBe(false)
    expect(Reflect.set(deferred, 'resolved', true)).toBe(false)
    expect(await Promise.resolve(deferred)).toBe(deferred)
  })

  it('commits once and reports which call won', async () => {
    const deferred = new Deferred<number>()
    const promise = deferred.promise
    expect(deferred.resolve(1)).toBe(true)
    expect(deferred.resolved).toBe(true)
    expect(deferred.resolve(2)).toBe(false)
    expect(deferred.reject(new Error('late'))).toBe(false)
    expect(deferred.promise).toBe(promise)
    expect(await deferred.promise).toBe(1)
  })

  it.each([undefined, null, false, 0, '', 'refused'])(
    'rejects once with the original reason %j',
    async (reason) => {
      const deferred = new Deferred<unknown>()
      expect(deferred.reject(reason)).toBe(true)
      expect(deferred.resolved).toBe(true)
      expect(deferred.reject('later')).toBe(false)
      expect(deferred.resolve(1)).toBe(false)
      const caught = await deferred.promise.then(
        () => undefined,
        (error: unknown) => error,
      )
      expect(caught).toBe(reason)
    },
  )

  it('preserves an object as the rejection reason', async () => {
    const reason = { code: 'refused' }
    const deferred = new Deferred<string>()
    expect(deferred.reject(reason)).toBe(true)
    expect(deferred.resolve('late')).toBe(false)
    const caught = await deferred.promise.then(
      () => undefined,
      (error: unknown) => error,
    )
    expect(caught).toBe(reason)
  })

  it('commits immediately when adopting a pending promise that later rejects', async () => {
    const source = Promise.withResolvers<string>()
    const deferred = new Deferred<string>()
    expect(deferred.resolve(source.promise)).toBe(true)
    expect(deferred.resolved).toBe(true)
    expect(deferred.resolve('later')).toBe(false)
    expect(deferred.reject(new Error('later'))).toBe(false)
    let settled = false
    void deferred.promise.then(
      () => {
        settled = true
      },
      () => {
        settled = true
      },
    )
    await Promise.resolve()
    expect(settled).toBe(false)
    const reason = new Error('source failed')
    source.reject(reason)
    const caught = await deferred.promise.then(
      () => undefined,
      (error: unknown) => error,
    )
    expect(caught).toBe(reason)
    expect(settled).toBe(true)
  })

  it('follows a pending promise that later fulfills', async () => {
    const source = Promise.withResolvers<string>()
    const deferred = new Deferred<string>()
    expect(deferred.resolve(source.promise)).toBe(true)
    expect(deferred.resolved).toBe(true)
    expect(deferred.resolve('later')).toBe(false)
    source.resolve('ready')
    expect(await deferred.promise).toBe('ready')
  })

  it('commits before reading an adopted thenable whose getter reenters', async () => {
    const deferred = new Deferred<string>()
    const failure = new Error('then getter failed')
    let reentrant: boolean | undefined
    const thenable = {
      // oxlint-disable-next-line unicorn/no-thenable -- Exercise a getter that reenters.
      get then(): PromiseLike<string>['then'] {
        reentrant = deferred.resolve('inner')
        throw failure
      },
    }
    expect(deferred.resolve(thenable)).toBe(true)
    expect(reentrant).toBe(false)
    expect(deferred.resolved).toBe(true)
    expect(deferred.resolve('later')).toBe(false)
    expect(deferred.reject('later')).toBe(false)
    const caught = await deferred.promise.then(
      () => undefined,
      (error: unknown) => error,
    )
    expect(caught).toBe(failure)
  })

  it('ignores reentrant settlement from an adopted thenable', async () => {
    const deferred = new Deferred<string>()
    let reentrant: boolean | undefined
    const thenable = {
      // oxlint-disable-next-line unicorn/no-thenable -- A foreign thenable reenters its adopter.
      then(resolve: (value: string) => void) {
        reentrant = deferred.reject('inner')
        resolve('outer')
      },
    }
    expect(deferred.resolve(thenable as PromiseLike<string>)).toBe(true)
    expect(deferred.resolved).toBe(true)
    expect(await deferred.promise).toBe('outer')
    expect(reentrant).toBe(false)
  })

  it('rejects with a TypeError when resolved with its own promise, like a native promise', async () => {
    const deferred = new Deferred<unknown>()
    expect(deferred.resolve(deferred.promise)).toBe(true)
    expect(deferred.resolved).toBe(true)
    const caught = await deferred.promise.then(
      () => undefined,
      (error: unknown) => error,
    )
    expect(caught).toBeInstanceOf(TypeError)
  })
})
