import { Deadline, Duration } from '@resiliencejs/time'
import { systemClock } from '@resiliencejs/time/system'
import { RejectedError, TimeoutError } from '@resiliencejs/policies/next'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { refreshCustomer } from '../examples/cache-leave.ts'
import * as once from '../examples/cache-once.ts'
import * as stampede from '../examples/cache-stampede.ts'
import { fetchCustomer } from '../examples/customers.ts'
import { getCustomer } from '../examples/get-customer.ts'
import { findCustomer } from '../examples/find-customer.ts'
import {
  customerInTime,
  explained,
  NotFoundError,
  outlast,
  patient,
  readWithin,
  runOnce,
  shared,
  StockUnknownError,
  unhurried,
  within,
} from '../examples/policies.ts'
import { readText } from '../examples/read-text.ts'
import { waitForJob } from '../examples/wait-for-job.ts'

const ada = { id: '42', name: 'Ada' }
const answer = () => Response.json(ada)
const unavailable = () => new Response('Try later', { status: 503 })

beforeEach(() => {
  vi.useFakeTimers()
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

interface Step {
  readonly after?: number
  readonly response: () => Response
}

/** A server that takes one step for each request and repeats the last. Aborting ends a request. */
function serve(...steps: [Step, ...Step[]]) {
  const signals: (AbortSignal | undefined)[] = []
  vi.stubGlobal('fetch', (_url: string, { signal }: { signal?: AbortSignal } = {}) => {
    const { after = 10, response } = steps[Math.min(signals.length, steps.length - 1)] ?? steps[0]
    signals.push(signal)
    const { promise, resolve, reject } = Promise.withResolvers<Response>()
    const timer = setTimeout(() => resolve(response()), after)
    signal?.addEventListener('abort', () => {
      clearTimeout(timer)
      reject(signal.reason)
    })
    return promise
  })
  return signals
}

it('retries the first example until a request succeeds', async () => {
  const requests = serve({ response: unavailable }, { response: answer })
  const log = vi.spyOn(console, 'log').mockReturnValue()
  const example = import('../examples/first-retry.ts')
  await vi.waitFor(() => expect(log).toHaveBeenCalledWith('Ada'))
  await example
  expect(requests).toHaveLength(2)
})

it('fails for a 503, which fetch alone would not', async () => {
  serve({ response: unavailable })
  const read = expect(fetchCustomer('42')).rejects.toThrow('The server answered 503')
  await vi.advanceTimersByTimeAsync(10)
  await read
})

it('gives each try two seconds and the call five', async () => {
  vi.spyOn(Math, 'random').mockReturnValue(0)
  const requests = serve({ after: 60_000, response: answer })
  let end: unknown
  void getCustomer('42').catch((error: unknown) => {
    end = error
  })
  await vi.advanceTimersByTimeAsync(4_999)
  expect(requests.map((signal) => signal?.aborted)).toEqual([true, true, false])
  expect(end).toBeUndefined()
  await vi.advanceTimersByTimeAsync(1)
  expect(TimeoutError.is(end)).toBe(true)
  expect(requests).toHaveLength(3)
})

it('answers with the first try that succeeds', async () => {
  const requests = serve({ response: unavailable }, { response: unavailable }, { response: answer })
  const read = getCustomer('42')
  await vi.advanceTimersByTimeAsync(1_000)
  expect(await read).toEqual(ada)
  expect(requests).toHaveLength(3)
})

it('limits a single read', async () => {
  serve({ after: 2_001, response: answer })
  const read = readWithin().catch((error: unknown) => error)
  await vi.advanceTimersByTimeAsync(2_000)
  expect(TimeoutError.is(await read)).toBe(true)
})

it('gives each call the time that is left, and starts nothing without any', async () => {
  const limit = within(Deadline.after(Duration.seconds(1), systemClock))
  const work = vi.fn(() => new Promise(() => {}))
  await vi.advanceTimersByTimeAsync(600)
  const first = limit.run(work).catch((error: unknown) => error)
  await vi.advanceTimersByTimeAsync(400)
  expect(TimeoutError.is(await first)).toBe(true)
  await expect(limit.run(work)).rejects.toSatisfy(TimeoutError.is)
  expect(work).toHaveBeenCalledTimes(1)
})

it('tells the caller on time, and later that the work has stopped', async () => {
  const reply = vi.fn()
  let end: unknown
  void outlast(
    () =>
      new Promise((resolve) => {
        setTimeout(() => resolve('Report'), 2_400)
      }),
    reply,
  ).then((result) => {
    end = result
  })
  await vi.advanceTimersByTimeAsync(2_000)
  expect(reply.mock.calls).toEqual([['Still working on it']])
  expect(end).toBeUndefined()
  await vi.advanceTimersByTimeAsync(400)
  expect(end).toEqual({ status: 'fulfilled', value: 'Report' })
})

it('retries four times at a fixed pace, but not what cannot succeed', async () => {
  const startedAt: number[] = []
  const begin = Date.now()
  const failing = patient().run(() => {
    startedAt.push(Date.now() - begin)
    throw new Error('Busy')
  })
  const failed = expect(failing).rejects.toThrow('Busy')
  await vi.advanceTimersByTimeAsync(1_000)
  await failed
  expect(startedAt).toEqual([0, 250, 500, 750, 1_000])

  const missing = vi.fn(() => {
    throw new NotFoundError()
  })
  await expect(patient().run(missing)).rejects.toThrow(NotFoundError)
  const refused = vi.fn(() => {
    throw new RejectedError()
  })
  await expect(patient().run(refused)).rejects.toThrow(RejectedError)
  expect([missing, refused].map((work) => work.mock.calls.length)).toEqual([1, 1])
})

it('throws an error of the application, or all of them', async () => {
  const { readStock, importFile } = explained()
  const failing = () => {
    let calls = 0
    return () => {
      calls += 1
      throw new Error(`Busy ${calls}`)
    }
  }
  const stock = readStock.run(failing()).catch((error: unknown) => error)
  const imported = importFile.run(failing()).catch((error: unknown) => error)
  await vi.advanceTimersByTimeAsync(1_000)
  expect(await stock).toBeInstanceOf(StockUnknownError)
  expect(await stock).toMatchObject({ cause: { message: 'Busy 3' } })
  expect(await imported).toMatchObject({
    errors: [{ message: 'Busy 1' }, { message: 'Busy 2' }, { message: 'Busy 3' }],
  })
})

it('waits for a try that timed out, and uses its late result', async () => {
  const book = vi.fn(async () => {
    await new Promise((resolve) => {
      setTimeout(resolve, 8_000)
    })
    return 'Seat 7'
  })
  const booked = unhurried().run(book)
  await vi.advanceTimersByTimeAsync(8_000)
  expect(await booked).toBe('Seat 7')
  expect(book).toHaveBeenCalledTimes(1)
})

it('tightens a shared policy for each try', async () => {
  const signals: AbortSignal[] = []
  const { search } = shared()
  void search
    .run(({ signal }) => {
      signals.push(signal as AbortSignal)
      return new Promise(() => {})
    })
    .catch(() => {})
  await vi.advanceTimersByTimeAsync(499)
  expect(signals.map(({ aborted }) => aborted)).toEqual([false])
  await vi.advanceTimersByTimeAsync(101)
  expect(signals.map(({ aborted }) => aborted)).toEqual([true, false])
})

it('runs a call once under a policy that retries', async () => {
  const createOrder = vi.fn(() => Promise.reject(new Error('Declined')))
  await expect(runOnce(createOrder)).rejects.toThrow('Declined')
  await vi.advanceTimersByTimeAsync(5_000)
  expect(createOrder).toHaveBeenCalledTimes(1)
})

it('covers the body of a response with the limit', async () => {
  const requests = serve({ response: () => new Response(new ReadableStream()) })
  const text = readText('https://api.example.com/customers/42').catch((error: unknown) => error)
  await vi.advanceTimersByTimeAsync(2_000)
  expect(TimeoutError.is(await text)).toBe(true)
  expect(requests.map((signal) => signal?.aborted)).toEqual([true])
})

it('handles a timeout, and passes on every other error', async () => {
  serve({ after: 60_000, response: answer }, { response: unavailable })
  const slow = customerInTime()
  await vi.advanceTimersByTimeAsync(2_000)
  expect(await slow).toBeUndefined()
  const failed = expect(customerInTime()).rejects.toThrow('The server answered 503')
  await vi.advanceTimersByTimeAsync(10)
  await failed
})

it('uses a fallback for a slow customer lookup and passes on other failures', async () => {
  serve({ response: answer }, { after: 2_000, response: answer }, { response: unavailable })
  const found = findCustomer('42')
  await vi.advanceTimersByTimeAsync(10)
  expect(await found).toEqual(ada)
  const slow = findCustomer('42')
  await vi.advanceTimersByTimeAsync(1_000)
  expect(await slow).toBeNull()
  const failed = expect(findCustomer('42')).rejects.toThrow('The server answered 503')
  await vi.advanceTimersByTimeAsync(10)
  await failed
})

it('sends a hundred requests in a stampede, and one with a shared flight', async () => {
  const sent = async (read: (id: string) => Promise<unknown>): Promise<number> => {
    const requests = serve({ response: answer })
    const callers = Promise.all(Array.from({ length: 100 }, () => read('42')))
    await vi.advanceTimersByTimeAsync(10)
    expect(await callers).toEqual(Array.from({ length: 100 }, () => ada))
    // The cache answers from now on.
    await read('42')
    return requests.length
  }
  expect(await sent(stampede.getCustomer)).toBe(100)
  expect(await sent(once.getCustomer)).toBe(1)
})

it('gives an error to everyone on the flight, and then tries again', async () => {
  const requests = serve({ response: unavailable }, { response: answer })
  const callers = Promise.allSettled([once.getCustomer('7'), once.getCustomer('7')])
  await vi.advanceTimersByTimeAsync(10)
  expect((await callers).map(({ status }) => status)).toEqual(['rejected', 'rejected'])
  const next = once.getCustomer('7')
  await vi.advanceTimersByTimeAsync(10)
  expect(await next).toEqual(ada)
  expect(requests).toHaveLength(2)
})

it('lets one caller leave, and aborts the request when everyone has', async () => {
  const requests = serve({ response: answer })
  const [first, second] = [new AbortController(), new AbortController()]
  const callers = Promise.allSettled([
    refreshCustomer('42', first.signal),
    refreshCustomer('42', second.signal),
  ])
  first.abort('Page closed')
  await vi.advanceTimersByTimeAsync(1)
  expect(requests.map((signal) => signal?.aborted)).toEqual([false])
  second.abort('Page closed')
  expect(requests.map((signal) => signal?.aborted)).toEqual([true])
  expect((await callers).map(({ status }) => status)).toEqual(['rejected', 'rejected'])
})

it('retries a failed job check and returns the finished job', async () => {
  const done = { status: 'done' } as const
  const check = vi
    .fn()
    .mockRejectedValueOnce(new Error('temporarily unavailable'))
    .mockResolvedValue(done)
  const job = waitForJob(check, { id: 'job-42' })
  await vi.advanceTimersByTimeAsync(100)
  expect(await job).toBe(done)
  expect(check).toHaveBeenCalledTimes(2)
})
