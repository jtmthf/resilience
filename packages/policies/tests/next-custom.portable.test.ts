import { expect, it } from '@fixture/test-runner'
import { CancellationError } from '@resiliencejs/cancellation'
import {
  custom,
  policy,
  StepEndedError,
  timeout,
  type Policy,
  type StartedCall,
} from '@resiliencejs/policies/next'
import { caught, withVirtualTime } from './virtual-time.js'

/** A retry of the application's own. */
const again = (retries: number): Policy =>
  custom(async (next, context) => {
    for (let left = retries; ; left -= 1) {
      try {
        return await next()
      } catch (error) {
        if (left === 0 || context.retryPrevented || context.signal.aborted) throw error
      }
    }
  })

it('replaces a policy defined by the application that runs the work again', async () => {
  let calls = 0
  const flaky = () => {
    calls += 1
    if (calls < 3) throw new Error(`down ${calls}`)
    return 'up'
  }
  expect(await again(2).run(flaky)).toBe('up')
  calls = 0
  expect(await caught(again(1).run(flaky))).toMatchObject({ message: 'down 2' })
})

it('replaces a transform by changing the result inside the work or after it', async () => {
  const list = policy(timeout('1s'), again(1))
  const inside = await list.run(async () => (await Promise.resolve([1, 2])).length)
  const after = (await list.run(() => [1, 2])).length
  expect([inside, after]).toEqual([2, 2])
})

it('shares one object between all tries of a call, and no other call', async () => {
  const seen: object[] = []
  const key = custom((next, { operation }) => {
    seen.push(operation)
    return next()
  })
  let calls = 0
  const flaky = policy(key, again(1), key).wrap(() => {
    calls += 1
    if (calls === 1) throw new Error('down')
  })
  await flaky()
  await flaky()
  const [first, , , other] = seen
  expect(seen.length).toBe(5)
  expect(new Set(seen)).toEqual(new Set([first, other]))
  expect(seen.slice(0, 3).every((operation) => operation === first)).toBe(true)
  expect(other).not.toBe(first)
})

it('can prevent repetition by any step of the same call', async () => {
  let calls = 0
  const unsafe = custom(async (next, { preventRetry }) => {
    try {
      return await next()
    } catch (error) {
      if (calls === 2) preventRetry()
      throw error
    }
  })
  const work = () => {
    calls += 1
    throw new Error(`down ${calls}`)
  }
  for (const list of [policy(again(5), unsafe), policy(again(5), again(5), unsafe)]) {
    calls = 0
    expect(await caught(list.run(work))).toMatchObject({ message: 'down 2' })
  }
  calls = 2
  expect(await caught(policy(again(1)).run(work))).toMatchObject({ message: 'down 4' })
})

it.each<[string, (step: Policy) => Policy]>([
  ['directly', (step) => policy(step, timeout('1s'))],
  ['through another step', (step) => policy(step, again(0), timeout('1s'))],
  ['through a longer timeout', (step) => policy(step, timeout('9s'), timeout('1s'))],
])('learns %s how work that timed out really ended', (_, listOf) =>
  withVirtualTime(async (time) => {
    const ends: unknown[] = []
    const watching = custom((next) => {
      const { result, stopped } = next.start()
      void stopped.then((end) => ends.push(end, time.now()))
      return result
    })
    const error = caught(listOf(watching).run(() => time.sleep(3_000, 'late')))
    await time.advance(1_000)
    expect(await error).toMatchObject({ name: 'TimeoutError' })
    expect(ends).toEqual([])
    await time.advance(2_000)
    expect(ends).toEqual([{ status: 'fulfilled', value: 'late' }, 3_000])
  }),
)

it('has stopped only once everything it started has', () =>
  withVirtualTime(async (time) => {
    const first = custom(async (next) => {
      const calls = [next.start(), next.start()]
      const answer = await Promise.race(calls.map(({ result }) => result))
      for (const { cancel } of calls) cancel('no longer needed')
      return answer
    })
    let delay = 0
    const reasons: unknown[] = []
    const call = first
      .wrap(({ signal }) => {
        signal.addEventListener('abort', () => reasons.push(signal.reason))
        delay += 1_000
        return time.sleep(delay, delay)
      })
      .start()
    let stoppedAt: number | undefined
    void call.stopped.then(() => (stoppedAt = time.now()))
    await time.advance(1_000)
    expect(await call.result).toBe(1_000)
    expect(reasons).toContain('no longer needed')
    expect(stoppedAt).toBe(undefined)
    await time.advance(1_000)
    expect(stoppedAt).toBe(2_000)
    expect(await call.stopped).toEqual({ status: 'fulfilled', value: 1_000 })
  }))

it('can cancel what it started without cancelling the call', async () => {
  const replacing = custom(async (next) => {
    const hung = next.start()
    hung.cancel()
    expect(CancellationError.is(await caught(hung.result))).toBe(true)
    return next()
  })
  let calls = 0
  const result = policy(replacing, timeout('1s')).run(({ signal }) => {
    calls += 1
    return calls === 1 ? new Promise<string>(() => {}) : `aborted: ${signal.aborted}`
  })
  expect(await result).toBe('aborted: false')
})

it('ends with its own failure when it replaces that of the work', async () => {
  const own = new Error('own')
  const call = custom(async (next) => {
    await next().catch(() => {})
    throw own
  })
    .wrap(() => Promise.reject(new Error('down')))
    .start()
  expect(await caught(call.result)).toBe(own)
  expect(await call.stopped).toEqual({ status: 'rejected', reason: own })
})

it('passes on what a step throws at once', async () => {
  const error = new Error('broken step')
  const broken = custom(() => {
    throw error
  })
  expect(await caught(policy(timeout('1s'), broken).run(() => 1))).toBe(error)
})

it('runs nothing more once it has ended', async () => {
  let calls = 0
  let later: (() => Promise<unknown>) | undefined
  let startLater: (() => StartedCall<unknown>) | undefined
  const leaking = custom((next) => {
    later = next
    startLater = next.start
    return next()
  })
  await leaking.run(() => (calls += 1))
  await Promise.resolve()
  const error = await caught(later?.() ?? Promise.resolve())
  expect(StepEndedError.is(error)).toBe(true)
  expect(error).toMatchObject({ code: 'ERR_STEP_ENDED' })
  expect(startLater).toThrow(StepEndedError)
  expect(calls).toBe(1)
})

it('does not start once the call was cancelled, and neither does what it protects', async () => {
  let entered = 0
  let calls = 0
  const controller = new AbortController()
  const cancelling = custom((next) => {
    controller.abort('left')
    return next()
  })
  const counting = custom((next) => {
    entered += 1
    return next()
  })
  const result = policy(cancelling, counting).run(() => (calls += 1), {
    signal: controller.signal,
  })
  expect(await caught(result)).toBe('left')
  expect([entered, calls]).toEqual([0, 0])
})

it.each([
  ['next', (next: () => Promise<unknown>) => void next()],
  ['next.start', (_: unknown, start: () => unknown) => void start()],
])('can ignore how %s ends', async (_, ignore) => {
  const twice = custom(async (next) => {
    const first = await next()
    ignore(next, next.start)
    return first
  })
  let calls = 0
  const result = twice.run(() => {
    calls += 1
    if (calls === 2) throw new Error('reported as unhandled unless the step counts as its handler')
    return calls
  })
  expect(await result).toBe(1)
  await new Promise<void>((resolve) => {
    setTimeout(resolve, 0)
  })
  expect(calls).toBe(2)
})

it('hears at once that the call was cancelled, even if the work ignores it', () =>
  withVirtualTime(async (time) => {
    const heard: unknown[] = []
    const cleaning = custom(async (next) => {
      try {
        return await next()
      } catch (error) {
        heard.push(error, time.now())
        throw error
      }
    })
    const error = caught(policy(timeout('1s'), cleaning).run(() => time.sleep(5_000, 'late')))
    await time.advance(1_000)
    expect(heard).toEqual([await error, 1_000])
  }))

it('does not cancel a try that has stopped along with the one that runs', () =>
  withVirtualTime(async (time) => {
    const signals: AbortSignal[] = []
    const call = again(1)
      .wrap(({ signal }) => {
        signals.push(signal)
        if (signals.length === 1) throw new Error('down')
        return time.sleep(1_000, 'late')
      })
      .start()
    await time.advance(0)
    call.cancel()
    expect(CancellationError.is(await caught(call.result))).toBe(true)
    expect(signals.map(({ aborted }) => aborted)).toEqual([false, true])
  }))

it.each([
  ['succeeded', false],
  ['failed', true],
])('tells that work %s late, even if the step tried again in vain', (_, fails) =>
  withVirtualTime(async (time) => {
    const error = new Error('late')
    const stubborn = custom((next) => next().catch(() => next()))
    let calls = 0
    const call = policy(timeout('1s'), stubborn)
      .wrap(async () => {
        calls += 1
        await time.sleep(3_000, undefined)
        if (fails) throw error
        return 'late'
      })
      .start()
    await time.advance(3_000)
    expect(await call.stopped).toEqual(
      fails ? { status: 'rejected', reason: error } : { status: 'fulfilled', value: 'late' },
    )
    expect(calls).toBe(1)
  }),
)

it('prefers the late success of one try to the late failure of another', () =>
  withVirtualTime(async (time) => {
    const both = custom((next) => Promise.all([next(), next()]).then(([first]) => first))
    let calls = 0
    const call = policy(timeout('1s'), both)
      .wrap(async () => {
        calls += 1
        if (calls === 1) return time.sleep(2_000, 'late')
        await time.sleep(3_000, undefined)
        throw new Error('down')
      })
      .start()
    await time.advance(3_000)
    expect(await call.stopped).toEqual({ status: 'fulfilled', value: 'late' })
  }))

it('starts nothing from a listener that hears of the cancellation first', async () => {
  const controller = new AbortController()
  const nexts: (() => Promise<unknown>)[] = []
  const inner = custom((next) => {
    nexts.push(next)
    return next()
  })
  const both = custom((next) => Promise.race([next(), next()]))
  let calls = 0
  const result = policy(both, inner).run(
    ({ signal }) => {
      calls += 1
      signal.addEventListener('abort', () => {
        for (const next of nexts) void next().catch(() => {})
      })
      return new Promise<never>(() => {})
    },
    { signal: controller.signal },
  )
  controller.abort('left')
  expect(await caught(result)).toBe('left')
  expect(calls).toBe(2)
})
