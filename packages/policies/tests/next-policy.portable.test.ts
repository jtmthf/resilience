import { expect, it } from '@fixture/test-runner'
import { CancellationError, DeadlineExceededError } from '@resiliencejs/cancellation'
import {
  custom,
  policy,
  StepEndedError,
  timeout,
  TimeoutError,
  type Policy,
} from '@resiliencejs/policies/next'
import { caught, withVirtualTime } from './virtual-time.js'

/** Notes when a call enters and leaves this place in the list. */
function tracing(name: string, seen: string[]): Policy {
  return custom(async (next) => {
    seen.push(`enter ${name}`)
    try {
      return await next()
    } finally {
      seen.push(`leave ${name}`)
    }
  })
}

it('covers later pieces with earlier ones, through nested policies', async () => {
  const seen: string[] = []
  const shared = policy(tracing('b', seen), policy(tracing('c', seen)))
  const list = policy(tracing('a', seen), shared, tracing('d', seen))
  expect(await list.run(() => seen.push('work'))).toBe(5)
  expect(seen).toEqual([
    'enter a',
    'enter b',
    'enter c',
    'enter d',
    'work',
    'leave d',
    'leave c',
    'leave b',
    'leave a',
  ])
})

const lists: readonly (readonly [string, Policy])[] = [
  ['an empty list', policy()],
  ['a timeout', timeout('1s')],
  ['a custom step', custom((next) => next())],
  [
    'a nested list',
    policy(
      policy(timeout('2s')),
      custom((next) => next()),
      timeout('1s'),
    ),
  ],
]

it.each(lists)('runs work once through %s, whatever it returns', async (_, list) => {
  const thenable = {
    // oxlint-disable-next-line unicorn/no-thenable -- Work can return the promises of other libraries.
    then: (resolve: (value: string) => void) => resolve('thenable'),
  }
  const error = new Error('down')
  let calls = 0
  const count = <T>(answer: () => T) =>
    list.run(() => {
      calls += 1
      return answer()
    })
  expect(await count(() => 'value')).toBe('value')
  expect(await count(() => Promise.resolve('promise'))).toBe('promise')
  expect(await count(() => thenable)).toBe('thenable')
  expect(await caught(count(() => Promise.reject(error)))).toBe(error)
  const throwing = count(() => {
    throw error
  })
  expect(await caught(throwing)).toBe(error)
  expect(calls).toBe(5)
})

it.each(lists)('gives wrapped work its context and inputs through %s', async (_, list) => {
  const load = list.wrap(({ signal }, ...[id, count]: [string, number]) => ({
    id,
    count,
    aborted: signal.aborted,
  }))
  expect(await Promise.all([load('a', 1), load('b', 2)])).toEqual([
    { id: 'a', count: 1, aborted: false },
    { id: 'b', count: 2, aborted: false },
  ])
  expect(await load.start('c', 3).result).toEqual({ id: 'c', count: 3, aborted: false })
})

it.each(lists)('gives a caller who cancels their own reason through %s', (_, list) =>
  withVirtualTime(async (time) => {
    const controller = new AbortController()
    let signal: AbortSignal | undefined
    const result = list.run(
      (context) => {
        signal = context.signal
        return time.sleep(500, 'ignored the signal')
      },
      { signal: controller.signal },
    )
    await time.advance(100)
    const reason = { left: true }
    controller.abort(reason)
    expect(signal?.aborted).toBe(true)
    expect(signal?.reason).toBe(reason)
    expect(await caught(result)).toBe(reason)
    expect(time.now()).toBe(100)
    expect(time.pendingTimers).toBe(1)
  }),
)

it.each(lists)('starts nothing for a caller who has already left %s', async (_, list) => {
  const reason = new Error('left')
  let calls = 0
  const result = list.run(() => (calls += 1), { signal: AbortSignal.abort(reason) })
  expect(await caught(result)).toBe(reason)
  expect(calls).toBe(0)
})

it.each(lists)('stops following the caller once the work has stopped in %s', async (_, list) => {
  const controller = new AbortController()
  let signal: AbortSignal | undefined
  const work = ({ signal: own }: { signal: AbortSignal }) => {
    signal = own
  }
  await list.run(work, { signal: controller.signal })
  await new Promise<void>((resolve) => {
    setTimeout(resolve, 0)
  })
  controller.abort()
  expect(signal?.aborted).toBe(false)
})

it.each(lists)('tells when started work has really stopped in %s', (_, list) =>
  withVirtualTime(async (time) => {
    const load = list.wrap((_context, answer: string) => time.sleep(500, answer))
    const { result, stopped, cancel } = load.start('late')
    let end: unknown
    void stopped.then((settled) => (end = settled))
    await time.advance(100)
    cancel('first')
    cancel('second')
    expect(await caught(result)).toBe('first')
    await time.advance(399)
    expect(end).toBe(undefined)
    await time.advance(1)
    expect(end).toEqual({ status: 'fulfilled', value: 'late' })
    expect(time.pendingTimers).toBe(0)
  }),
)

it('keeps the first reason for work that looks at its signal later', async () => {
  const gate = Promise.withResolvers<void>()
  const call = policy()
    .wrap(async (context) => {
      await gate.promise
      const reason: unknown = context.signal.reason
      return [context.signal.aborted, reason]
    })
    .start()
  call.cancel('first')
  call.cancel('second')
  gate.resolve()
  expect(await call.stopped).toEqual({ status: 'fulfilled', value: [true, 'first'] })
})

it('cancels started work with a recognizable error by default', async () => {
  const call = policy()
    .wrap(() => new Promise<never>(() => {}))
    .start()
  call.cancel()
  const error = await caught(call.result)
  expect(CancellationError.is(error)).toBe(true)
  expect(error).toMatchObject({ code: 'ERR_CANCELLED', message: 'The call was cancelled' })
})

it('still reaches work that outlives the result of a step', () =>
  withVirtualTime(async (time) => {
    let signal: AbortSignal | undefined
    const refreshing = custom((next) => {
      const { result } = next.start()
      return Promise.race([result, time.sleep(10, undefined)]).then(() => result)
    })
    const detached = custom(async (next) => {
      const call = next.start()
      await time.sleep(10, undefined)
      call.cancel('hidden')
      return call.result
    })
    const controller = new AbortController()
    const running = policy(
      refreshing,
      detached,
      custom((next) => next()),
    ).run(
      (context) => {
        signal = context.signal
        return time.sleep(100, 'done')
      },
      { signal: controller.signal },
    )
    await time.advance(5)
    controller.abort('left')
    expect(signal?.reason).toBe('left')
    expect(await caught(running)).toBe('left')
  }))

it('replaces executeOutcome with try and catch', () =>
  withVirtualTime(async (time) => {
    const describeEnd = async (work: () => unknown): Promise<string> => {
      try {
        return `success ${String(await timeout('1s').run(work))}`
      } catch (error) {
        return DeadlineExceededError.is(error) ? 'timeout' : `failure ${String(error)}`
      }
    }
    expect(await describeEnd(() => 1)).toBe('success 1')
    expect(await describeEnd(() => Promise.reject(new Error('down')))).toBe('failure Error: down')
    const slow = describeEnd(() => time.sleep(2_000, 1))
    await time.advance(1_000)
    expect(await slow).toBe('timeout')
  }))

it('refuses anything but a policy in the list', () => {
  const mistakes: readonly unknown[] = [undefined, {}, () => {}, [timeout('1s')]]
  for (const mistake of mistakes) expect(() => policy(mistake as Policy)).toThrow(TypeError)
})

it('recognizes its errors across copies, and keeps their codes', () => {
  class ForeignTimeoutError extends Error {
    get [Symbol.for('@resiliencejs/TimeoutError')](): true {
      return true
    }
  }
  const error = new TimeoutError()
  expect([error.name, error.code]).toEqual(['TimeoutError', 'ERR_DEADLINE_EXCEEDED'])
  expect(TimeoutError.is(error)).toBe(true)
  expect(DeadlineExceededError.is(error)).toBe(true)
  expect(TimeoutError.is(new ForeignTimeoutError())).toBe(true)
  const foreignStepEnded = { [Symbol.for('@resiliencejs/StepEndedError')]: true }
  expect(StepEndedError.is(foreignStepEnded)).toBe(true)
  expect(StepEndedError.is(error)).toBe(false)
  expect(TimeoutError.is(new DeadlineExceededError())).toBe(false)
  for (const value of [undefined, null, 'ERR_DEADLINE_EXCEEDED', { name: 'TimeoutError' }]) {
    expect(TimeoutError.is(value)).toBe(false)
  }
})
