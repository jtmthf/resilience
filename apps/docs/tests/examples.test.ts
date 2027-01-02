import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { TimeoutError } from '@resiliencejs/policies/next'
import { greet, readName } from '../examples/bounded-read.ts'
import type { Customer } from '../examples/customer.ts'
import { CustomerCache } from '../examples/customer-cache.ts'
import { lateRead } from '../examples/late-read.ts'
import { withinBudget } from '../examples/remaining-time.ts'

const ada: Customer = { id: '42', name: 'Ada' }

beforeEach(() => {
  vi.useFakeTimers()
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

/** A server that answers after a delay, unless the request is aborted first. */
function serve(delay: number, response: () => Response): void {
  vi.stubGlobal('fetch', (_url: string, { signal }: { signal: AbortSignal }) => {
    const { promise, resolve, reject } = Promise.withResolvers<Response>()
    const timer = setTimeout(() => resolve(response()), delay)
    signal.addEventListener('abort', () => {
      clearTimeout(timer)
      reject(signal.reason)
    })
    return promise
  })
}

it('tells the caller after two seconds, while a client that ignores its signal keeps going', async () => {
  let signal: AbortSignal | undefined
  const read = lateRead((_id, received) => {
    signal = received
    return new Promise((resolve) => {
      setTimeout(() => resolve(ada), 2_400)
    })
  })
  let isOver = false
  void read.then(() => {
    isOver = true
  })
  await vi.advanceTimersByTimeAsync(1_999)
  expect(signal?.aborted).toBe(false)
  await vi.advanceTimersByTimeAsync(1)
  expect(signal?.aborted).toBe(true)
  await vi.advanceTimersByTimeAsync(399)
  expect(isOver).toBe(false)
  await vi.advanceTimersByTimeAsync(1)
  expect(await read).toEqual({
    answer: 'No answer yet',
    end: { status: 'fulfilled', value: ada },
  })
})

it('greets a customer whose name arrives in time', async () => {
  serve(500, () => new Response('Ada'))
  const greeting = greet('https://customers.test/42')
  await vi.advanceTimersByTimeAsync(500)
  expect(await greeting).toBe('Hello, Ada')
})

it('greets without a name after two seconds', async () => {
  serve(5_000, () => new Response('Ada'))
  const greeting = greet('https://customers.test/42')
  await vi.advanceTimersByTimeAsync(2_000)
  expect(await greeting).toBe('Hello')
  expect(vi.getTimerCount()).toBe(0)
})

it('reports a returned 503 as a failure and not as a timeout', async () => {
  serve(0, () => new Response('Busy', { status: 503 }))
  const name = readName('https://customers.test/42').catch((error: unknown) => error)
  await vi.advanceTimersByTimeAsync(0)
  const error = await name
  expect(TimeoutError.is(error)).toBe(false)
  expect(error).toMatchObject({ message: 'The customer service answered 503' })
})

it('gives a later call only what is left of the budget, and starts nothing without any', async () => {
  const limit = withinBudget(performance.now() + 300)
  const never = (): Promise<never> => new Promise(() => {})
  const first = limit.run(never).catch((error: unknown) => error)
  await vi.advanceTimersByTimeAsync(300)
  expect(TimeoutError.is(await first)).toBe(true)
  const work = vi.fn(never)
  await expect(limit.run(work)).rejects.toBeInstanceOf(TimeoutError)
  expect(work).not.toHaveBeenCalled()
})

/** A cache whose requests wait for the test to answer them. */
function open() {
  const requests: { id: string; signal: AbortSignal; reply: PromiseWithResolvers<Customer> }[] = []
  const cache = new CustomerCache((id, signal) => {
    const reply = Promise.withResolvers<Customer>()
    requests.push({ id, signal, reply })
    return reply.promise
  })
  return { cache, requests }
}

it('loads a customer once for two reads at the same time, and then from the cache', async () => {
  const { cache, requests } = open()
  const reads = [cache.get('42'), cache.get('42'), cache.get('7')]
  expect(requests.map(({ id }) => id)).toEqual(['42', '7'])
  requests[0]?.reply.resolve(ada)
  requests[1]?.reply.resolve({ id: '7', name: 'Grace' })
  expect(await Promise.all(reads)).toEqual([ada, ada, { id: '7', name: 'Grace' }])
  expect(await cache.get('42')).toBe(ada)
  expect(requests).toHaveLength(2)
  cache.forget('42')
  void cache.get('42')
  expect(requests).toHaveLength(3)
})

it('keeps loading for the waiter that stays', async () => {
  const { cache, requests } = open()
  const leaving = new AbortController()
  const left = cache.get('42', { signal: leaving.signal })
  const stayed = cache.get('42')
  leaving.abort('Page closed')
  await expect(left).rejects.toBe('Page closed')
  expect(requests[0]?.signal.aborted).toBe(false)
  requests[0]?.reply.resolve(ada)
  expect(await stayed).toBe(ada)
  expect(requests).toHaveLength(1)
})

it('aborts once every waiter has left, and loads again for the next one', async () => {
  const { cache, requests } = open()
  const leaving = new AbortController()
  const left = cache.get('42', { signal: leaving.signal })
  leaving.abort('Page closed')
  await expect(left).rejects.toBe('Page closed')
  expect(requests[0]?.signal.aborted).toBe(true)
  const next = cache.get('42')
  expect(requests).toHaveLength(1)
  requests[0]?.reply.reject(new Error('Aborted'))
  await vi.waitFor(() => expect(requests).toHaveLength(2))
  requests[1]?.reply.resolve(ada)
  expect(await next).toBe(ada)
})
