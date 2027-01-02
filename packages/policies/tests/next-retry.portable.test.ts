import { expect, it } from '@fixture/test-runner'
import {
  custom,
  policy,
  RejectedError,
  retry,
  timeout,
  TimeoutError,
  type Policy,
  type RetryOptions,
} from '@resiliencejs/policies/next'
import { caught, withRandom, withVirtualTime, type VirtualTime } from './virtual-time.js'

const passOn = custom((next) => next())

/** Work that takes some time and then fails until the given call, with the time of every start. */
function flaky(time: VirtualTime, { until = Infinity, takes = 0 } = {}) {
  const starts: number[] = []
  const work = async () => {
    const call = starts.push(time.now())
    if (takes > 0) await time.sleep(takes, undefined)
    if (call < until) throw new Error(`down ${call}`)
    return call
  }
  return { starts, work }
}

it('makes two more calls by default, after a random part of 100 ms and then of 200 ms', () =>
  withVirtualTime((time) =>
    withRandom([0.5, 0.25], async () => {
      const { starts, work } = flaky(time)
      const error = caught(retry().run(work))
      await time.advance(1_000)
      expect(await error).toMatchObject({ message: 'down 3' })
      expect(starts).toEqual([0, 50, 100])
      expect(time.pendingTimers).toBe(0)
    }),
  ))

it.each([
  [0, 1],
  [1, 2],
  [4, 5],
])('replaces maxAttempts: with %s retries the work runs %s times', (retries, calls) =>
  withVirtualTime(async (time) => {
    const { starts, work } = flaky(time)
    const error = caught(retry({ retries, delay: '1s' }).run(work))
    await time.advance(60_000)
    expect(await error).toMatchObject({ message: `down ${calls}` })
    expect(starts.length).toBe(calls)
  }),
)

it('needs nothing declared about the work, as readOnly and idempotent did', () =>
  withVirtualTime(async (time) => {
    const { starts, work } = flaky(time, { until: 2 })
    const result = retry({ delay: '1s' }).run(work)
    await time.advance(1_000)
    expect(await result).toBe(2)
    expect(starts).toEqual([0, 1_000])
  }))

it('refuses a number of retries that it cannot count to', () => {
  for (const retries of [-1, 0.5, Number.NaN, -Infinity]) {
    expect(() => retry({ retries })).toThrow(RangeError)
  }
})

it('runs work again that throws instead of returning a failure, and nothing that returns', () =>
  withVirtualTime(async (time) => {
    class HttpError extends Error {
      readonly status: number
      constructor(status: number) {
        super(`Status ${status}`)
        this.status = status
      }
    }
    const statuses = [503, 503, 404]
    const respond = () => Promise.resolve({ status: statuses.shift() })
    const asking = retry({
      retries: 9,
      delay: '0s',
      shouldRetry: (error) => error instanceof HttpError && error.status >= 500,
    })
    const request = async () => {
      const { status = 200 } = await respond()
      if (status >= 400) throw new HttpError(status)
      return status
    }
    expect(await caught(asking.run(request))).toMatchObject({ status: 404 })
    expect(statuses).toEqual([])
    statuses.push(503)
    expect(await asking.run(respond)).toEqual({ status: 503 })
    await time.advance(0)
  }))

it('repeats a write only after an error that says it had no effect', async () => {
  class NotSentError extends Error {}
  const write = async (...failures: Error[]) => {
    let writes = 0
    const list = retry({ delay: '0s', shouldRetry: (error) => error instanceof NotSentError })
    const error = await caught(
      list.run(() => {
        writes += 1
        throw failures.shift() ?? new Error('unexpected')
      }),
    )
    return [writes, error]
  }
  const uncertain = new Error('connection lost')
  expect(await write(new NotSentError(), uncertain)).toEqual([2, uncertain])
  expect(await write(uncertain, new NotSentError())).toEqual([1, uncertain])
})

it.each([
  ['now', (answer: boolean) => answer],
  ['later', (answer: boolean) => Promise.resolve(answer)],
])('asks whether to go on, which can be answered %s, unless no retries are left', (_, reply) =>
  withVirtualTime(async (time) => {
    const asked: unknown[] = []
    const shouldRetry = (error: unknown) => {
      asked.push(error)
      return reply(asked.length < 3)
    }
    const { starts, work } = flaky(time)
    const error = await caught(retry({ retries: 5, delay: '0s', shouldRetry }).run(work))
    expect(asked.length).toBe(3)
    expect(asked[2]).toBe(error)
    expect(starts.length).toBe(3)
    await caught(retry({ retries: 1, delay: '0s', shouldRetry: () => reply(true) }).run(work))
    expect(starts.length).toBe(5)
    await caught(retry({ retries: 0, shouldRetry }).run(work))
    expect(asked.length).toBe(3)
  }),
)

it('never repeats a refusal, including one of the application or of another copy', async () => {
  class ClosedError extends RejectedError {
    override readonly code = 'ERR_CLOSED'
  }
  const foreign = Object.assign(new Error('foreign'), {
    [Symbol.for('@resiliencejs/RejectedError')]: true,
  })
  for (const refusal of [new RejectedError(), new ClosedError('closed'), foreign]) {
    let calls = 0
    const refusing = custom(() => {
      calls += 1
      throw refusal
    })
    let asked = 0
    const shouldRetry = () => (asked += 1) > 0
    const list = policy(retry({ shouldRetry }), refusing)
    expect(await caught(list.run(() => 'started'))).toBe(refusal)
    expect([calls, asked]).toEqual([1, 0])
  }
  expect(new RejectedError()).toMatchObject({ name: 'RejectedError', code: 'ERR_REJECTED' })
  expect(RejectedError.is(new TimeoutError())).toBe(false)
})

it.each<[string, RetryOptions]>([
  [
    'shouldRetry throws',
    {
      shouldRetry: () => {
        throw new TypeError('mistake')
      },
    },
  ],
  ['shouldRetry rejects', { shouldRetry: () => Promise.reject(new TypeError('mistake')) }],
  [
    'delay throws',
    {
      delay: () => {
        throw new TypeError('mistake')
      },
    },
  ],
])('gives the caller the error when %s', async (_, options) => {
  let calls = 0
  const call = retry(options)
    .wrap(() => {
      calls += 1
      throw new Error('down')
    })
    .start()
  expect(await caught(call.result)).toMatchObject({ message: 'mistake' })
  expect(await call.stopped).toMatchObject({ reason: { message: 'mistake' } })
  expect(calls).toBe(1)
})

const inOrders: readonly (readonly [string, (...pieces: Policy[]) => Policy])[] = [
  ['directly', (...pieces) => policy(...pieces)],
  ['in nested policies', (...pieces) => policy(...pieces.map((piece) => policy(piece)))],
  [
    'between other pieces',
    (...pieces) => policy(passOn, ...pieces.flatMap((piece) => [piece, timeout('1h'), passOn])),
  ],
]

it.each(inOrders)('limits each try or all of them by its place in the list, %s', (_, listOf) =>
  withVirtualTime(async (time) => {
    const again = retry({ retries: 3, delay: '1s' })
    const hung = async (list: Policy) => {
      const startedAt = time.now()
      const { starts, work } = flaky(time, { takes: 60_000 })
      const error = caught(list.run(work))
      let heardAfter: number | undefined
      void error.then(() => (heardAfter = time.now() - startedAt))
      await time.advance(300_000)
      expect(TimeoutError.is(await error)).toBe(true)
      return { heardAfter, starts: starts.map((at) => at - startedAt) }
    }
    const each = { heardAfter: 11_000, starts: [0, 3_000, 6_000, 9_000] }
    expect(await hung(listOf(again, timeout('2s')))).toEqual(each)
    expect(await hung(listOf(timeout('2s'), again))).toEqual({ heardAfter: 2_000, starts: [0] })
    const both = listOf(timeout('5s'), again, timeout('2s'))
    expect(await hung(both)).toEqual({ heardAfter: 5_000, starts: [0, 3_000] })
    expect(time.pendingTimers).toBe(0)
  }),
)

it.each(inOrders)('runs the work once with retry: false, %s', async (_, listOf) => {
  const again = retry({ delay: '0s' })
  const error = new Error('charged, then lost')
  let calls = 0
  const charge = () => {
    calls += 1
    throw error
  }
  for (const list of [listOf(again), listOf(again, again)]) {
    calls = 0
    expect(await caught(list.run(charge, { retry: false }))).toBe(error)
    expect(await caught(list.wrap(charge, { retry: false })())).toBe(error)
    const later = () => Promise.resolve().then(charge)
    expect(await caught(list.wrap(later, { retry: false }).start().result)).toBe(error)
    expect(calls).toBe(3)
    expect(await caught(list.run(charge))).toBe(error)
    expect(calls).toBeGreaterThan(4)
  }
})

it.each<[string, Policy]>([
  ['a step that does not ask', custom((next) => next().catch(() => next()))],
  [
    'a policy that a step runs by itself',
    custom((next) => retry({ retries: Infinity, delay: '0s' }).run(next)),
  ],
])('refuses %s a second run with retry: false', async (_, step) => {
  const error = new Error('charged, then lost')
  let calls = 0
  const list = policy(retry({ delay: '0s' }), step)
  const failing = () => {
    calls += 1
    throw error
  }
  const refusal = await caught(list.run(failing, { retry: false }))
  expect(RejectedError.is(refusal)).toBe(true)
  expect(refusal).toMatchObject({ cause: error })
  expect(calls).toBe(1)
})

it('gives a second copy the result of the first if the work must not run twice', () =>
  withVirtualTime(async (time) => {
    const copying = custom((next) => Promise.race([next(), next()]))
    let calls = 0
    const result = copying.run(
      () => {
        calls += 1
        return time.sleep(100, 'charged')
      },
      { retry: false },
    )
    await time.advance(100)
    expect(await result).toBe('charged')
    expect(calls).toBe(1)
  }))

it('can choose inside a list whether to retry, as when did', async () => {
  let isRead = true
  const onlyReads = custom((next, { preventRetry }) => {
    if (!isRead) preventRetry()
    return next()
  })
  let calls = 0
  const work = () => {
    calls += 1
    throw new Error(`down ${calls}`)
  }
  const again = retry({ retries: 1, delay: '0s' })
  for (const list of [policy(onlyReads, again), policy(again, timeout('1s'), onlyReads)]) {
    calls = 0
    isRead = true
    expect(await caught(list.run(work))).toMatchObject({ message: 'down 2' })
    isRead = false
    expect(await caught(list.run(work))).toMatchObject({ message: 'down 3' })
  }
})

it('does not ask for a delay once the caller has left', () =>
  withVirtualTime(async (time) => {
    const controller = new AbortController()
    let asked = 0
    const delay = () => {
      asked += 1
      return '1s'
    }
    const list = retry({ delay, shouldRetry: () => time.sleep(500, true) })
    const work = () => Promise.reject(new Error('down'))
    const error = caught(list.run(work, { signal: controller.signal }))
    await time.advance(100)
    controller.abort('left')
    await time.advance(1_000)
    expect(await error).toBe('left')
    expect(asked).toBe(0)
  }))

it('does not go on if a step prevents it while it waits', () =>
  withVirtualTime(async (time) => {
    const { starts, work } = flaky(time, { takes: 3_000 })
    const unsafe = custom((next, { preventRetry }) => {
      const { result, stopped } = next.start()
      void stopped.then(preventRetry)
      return result
    })
    const list = policy(retry({ delay: '5s' }), timeout('1s'), unsafe)
    const error = caught(list.run(work))
    await time.advance(6_000)
    expect(TimeoutError.is(await error)).toBe(true)
    expect(starts).toEqual([0])
  }))

it.each(['while it waits', 'while it is asked', 'while work ignores it'])(
  'gives a caller who leaves their own reason at once %s',
  (moment) =>
    withVirtualTime(async (time) => {
      const controller = new AbortController()
      const { starts, work } = flaky(time, { takes: moment === 'while work ignores it' ? 500 : 0 })
      const isAsked = moment === 'while it is asked'
      const shouldRetry = () => (isAsked ? time.sleep(500, true) : true)
      const list = retry({ delay: '1s', shouldRetry })
      const error = caught(list.run(work, { signal: controller.signal }))
      await time.advance(100)
      controller.abort('left')
      expect(await error).toBe('left')
      expect(time.now()).toBe(100)
      expect(time.pendingTimers).toBe(moment === 'while it waits' ? 0 : 1)
      await time.advance(5_000)
      expect(starts).toEqual([0])
    }),
)

it('gives every try a signal of its own, which outlives a failure unharmed', async () => {
  const signals: AbortSignal[] = []
  const call = retry({ retries: 1, delay: '0s' })
    .wrap(({ signal }) => {
      signals.push(signal)
      if (signals.length === 1) throw new Error('down')
      return new Promise<never>(() => {})
    })
    .start()
  for (let turn = 0; turn < 20; turn += 1) await Promise.resolve()
  call.cancel('left')
  expect(await caught(call.result)).toBe('left')
  expect(signals.map(({ aborted }) => aborted)).toEqual([false, true])
})

it('has stopped once every try has, and tells how the last one really ended', () =>
  withVirtualTime(async (time) => {
    const lengths = [9_000, 2_000]
    const call = policy(retry({ retries: 1, delay: '1s' }), timeout('1s'))
      .wrap(() => time.sleep(lengths.shift() ?? 0, `${lengths.length} left`))
      .start()
    let stoppedAt: number | undefined
    void call.stopped.then(() => (stoppedAt = time.now()))
    await time.advance(3_000)
    expect(TimeoutError.is(await caught(call.result))).toBe(true)
    await time.advance(10_000)
    expect(stoppedAt).toBe(9_000)
    expect(await call.stopped).toEqual({ status: 'fulfilled', value: '0 left' })
  }))

it('keeps the tries and delays of concurrent calls apart', () =>
  withVirtualTime(async (time) => {
    const list = retry({ retries: 2, delay: (_, attempt) => `${attempt}s` })
    const first = flaky(time)
    const second = flaky(time, { until: 3 })
    const error = caught(list.run(first.work))
    await time.advance(500)
    const result = list.run(second.work)
    await time.advance(5_000)
    expect(await error).toMatchObject({ message: 'down 3' })
    expect(await result).toBe(3)
    expect([first.starts, second.starts]).toEqual([
      [0, 1_000, 3_000],
      [500, 1_500, 3_500],
    ])
  }))

it.each<[string, (time: VirtualTime) => Policy]>([
  ['a timer', () => timeout('1s')],
  ['a timer inside', () => policy(timeout('1s'), passOn, timeout('2s'))],
])('lets %s end endless retries without a delay', (_, around) =>
  withVirtualTime(async (time) => {
    let calls = 0
    const list = policy(around(time), retry({ retries: Infinity, delay: '0s' }))
    const error = caught(
      list.run(() => {
        calls += 1
        throw new Error('down')
      }),
    )
    // The virtual clock only moves on once the retries give timers a turn.
    for (let turn = 0; turn < 10; turn += 1) await time.advance(100)
    expect(TimeoutError.is(await error)).toBe(true)
    expect(calls).toBeGreaterThan(64)
    const callsAtTheEnd = calls
    await time.advance(1_000)
    expect(calls).toBe(callsAtTheEnd)
  }),
)

it('lets a caller leave endless retries without a delay', async () => {
  const controller = new AbortController()
  setTimeout(() => controller.abort('left'), 5)
  const result = retry({ retries: Infinity, delay: '0s' }).run(
    () => {
      throw new Error('down')
    },
    { signal: controller.signal },
  )
  expect(await caught(result)).toBe('left')
})
