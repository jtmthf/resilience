import { expect, it } from '@fixture/test-runner'
import {
  custom,
  fallback,
  policy,
  poll,
  PollingExhaustedError,
  retry,
  timeout,
  TimeoutError,
} from '@resiliencejs/policies/next'
import { createSchedule, linear } from '@resiliencejs/schedule'
import { Duration } from '@resiliencejs/time'
import { caught, withVirtualTime } from './virtual-time.js'

it('checks at once and waits from the end of each unfinished check', () =>
  withVirtualTime(async (time) => {
    const starts: number[] = []
    const result = poll(
      () => {
        starts.push(time.now())
        return time.sleep(300, { done: starts.length === 3 })
      },
      { every: '1s', until: (job) => job.done },
    )

    expect(starts).toEqual([0])
    await time.advance(2_900)
    expect(starts).toEqual([0, 1_300, 2_600])
    expect(await result).toEqual({ done: true })
    expect(time.pendingTimers).toBe(0)
  }))

it('can collect or reduce checks and use their values to choose the next delay', () =>
  withVirtualTime(async (time) => {
    const samples: number[] = []
    let sum = 0
    const accepted = poll(
      () => {
        const sample = samples.length + 1
        samples.push(sample)
        sum += sample
        return sample
      },
      {
        every: (sample, checks) => Duration.milliseconds(100 * (sample + checks)),
        until: async () => sum >= 6,
      },
    )

    await time.advance(599)
    expect(samples).toEqual([1, 2])
    await time.advance(1)
    expect(await accepted).toBe(3)
    expect(samples).toEqual([1, 2, 3])
    expect(sum).toBe(6)
  }))

it('starts a fresh schedule for each poll and reports exhaustion with the last result', () =>
  withVirtualTime(async (time) => {
    const schedule = linear({ initial: '100ms', increment: '200ms' }).limit(2)
    const start = () => {
      const checks: number[] = []
      const result = caught(
        poll(() => checks.push(time.now()), { every: schedule, until: () => false }),
      )
      return { checks, result }
    }
    const first = start()
    await time.advance(50)
    const second = start()
    await time.advance(400)

    expect(first.checks).toEqual([0, 100, 400])
    expect(second.checks).toEqual([50, 150, 450])
    for (const result of [first.result, second.result]) {
      const error = await result
      expect(PollingExhaustedError.is(error)).toBe(true)
      expect(error).toMatchObject({
        lastValue: 3,
        observations: 3,
        elapsed: Duration.milliseconds(400),
      })
    }
  }))

it.each(['before the first check', 'during a wait', 'during a check'])(
  'preserves the caller reason %s',
  (when) =>
    withVirtualTime(async (time) => {
      const controller = new AbortController()
      const reason = new Error('caller left')
      let checks = 0
      let received: AbortSignal | undefined
      if (when === 'before the first check') controller.abort(reason)
      const result = caught(
        poll(
          ({ signal }) => {
            received = signal
            checks += 1
            return when === 'during a check'
              ? time.sleep(500, false).then(() => {
                  throw new Error('late failure')
                })
              : false
          },
          { every: '100ms', until: () => false, signal: controller.signal },
        ),
      )
      await time.advance(0)
      controller.abort(reason)
      expect(await result).toBe(reason)
      expect(checks).toBe(when === 'before the first check' ? 0 : 1)
      if (received) expect(received.reason).toBe(reason)
      expect(time.pendingTimers).toBe(when === 'during a check' ? 1 : 0)
      await time.advance(500)
      expect(time.pendingTimers).toBe(0)
    }),
)

it('limits the whole poll or each check according to where the timeout goes', () =>
  withVirtualTime(async (time) => {
    const limit = timeout('250ms')
    const starts: number[] = []
    const whole = caught(
      limit.run(({ signal }) =>
        poll(
          () => {
            starts.push(time.now())
            return false
          },
          { every: '100ms', until: Boolean, signal },
        ),
      ),
    )
    await time.advance(250)
    expect(TimeoutError.is(await whole)).toBe(true)
    expect(starts).toEqual([0, 100, 200])
    expect(time.pendingTimers).toBe(0)

    let checks = 0
    const each = poll(({ signal }) => limit.run(() => time.sleep(200, ++checks), { signal }), {
      every: '100ms',
      until: (value) => value === 2,
    })
    await time.advance(500)
    expect(await each).toBe(2)
    expect(time.pendingTimers).toBe(0)
  }))

it('fails a check at once and can retry a check or restart the whole poll', () =>
  withVirtualTime(async (time) => {
    const failure = new Error('offline')
    const check = (starts: number[]) => {
      starts.push(time.now())
      if (starts.length === 2) throw failure
      return starts.length === 3
    }
    const options = { every: '100ms', until: Boolean }
    const again = retry({ retries: 1, delay: '10ms' })
    const plainStarts: number[] = []
    const plain = caught(poll(() => check(plainStarts), options))
    await time.advance(100)
    expect(await plain).toBe(failure)
    expect(plainStarts).toEqual([0, 100])
    expect(time.pendingTimers).toBe(0)

    const innerStarts: number[] = []
    const inner = poll(({ signal }) => again.run(() => check(innerStarts), { signal }), options)
    await time.advance(110)
    expect(await inner).toBe(true)
    expect(innerStarts).toEqual([100, 200, 210])

    const outerStarts: number[] = []
    const outer = again.run(({ signal }) => poll(() => check(outerStarts), { ...options, signal }))
    await time.advance(110)
    expect(await outer).toBe(true)
    expect(outerStarts).toEqual([210, 310, 320])
  }))

it('applies a custom step and fallback to each check or the whole poll', () =>
  withVirtualTime(async (time) => {
    const recover = fallback(() => ({ done: false }))
    let entries = 0
    const record = custom((next) => {
      entries += 1
      return next()
    })
    const protect = policy(record, recover)
    let checks = 0
    const fetchStatus = () => {
      if (++checks === 1) throw new Error('offline')
      return { done: true }
    }
    const options = { every: '100ms', until: (job: { done: boolean }) => job.done }
    const inner = poll(({ signal }) => protect.run(fetchStatus, { signal }), options)
    await time.advance(100)
    expect(await inner).toEqual({ done: true })
    expect(entries).toBe(2)

    checks = 0
    expect(await protect.run(({ signal }) => poll(fetchStatus, { ...options, signal }))).toEqual({
      done: false,
    })
    expect(entries).toBe(3)
    expect(time.pendingTimers).toBe(0)
  }))

it('gives cancellation a turn with zero delay and immediate checks', () =>
  withVirtualTime(async (time) => {
    const controller = new AbortController()
    let checks = 0
    const result = caught(
      poll(() => ++checks, { every: '0ms', until: () => false, signal: controller.signal }),
    )
    const reason = new Error('cancelled by a timer')
    setTimeout(() => controller.abort(reason), 0)
    await time.advance(0)
    expect(await result).toBe(reason)
    expect(checks).toBe(1)
    expect(time.pendingTimers).toBe(0)
  }))

it('preserves a cancellation reason when a schedule initializer also throws', async () => {
  const controller = new AbortController()
  const reason = new Error('caller left')
  let checks = 0
  const every = createSchedule(
    () => {
      controller.abort(reason)
      throw new Error('schedule unavailable')
    },
    () => ({ type: 'stop' }),
  )
  const result = poll(() => ++checks, { every, until: () => false, signal: controller.signal })
  expect(await caught(result)).toBe(reason)
  expect(checks).toBe(0)
})

it('preserves the abort reason when a check aborts synchronously and returns a rejection', async () => {
  const controller = new AbortController()
  const reason = new Error('caller left')
  const result = poll(
    () => {
      controller.abort(reason)
      return Promise.reject(new Error('check failed'))
    },
    { every: '1s', until: () => false, signal: controller.signal },
  )
  expect(await caught(result)).toBe(reason)
})

it('awaits a native predicate promise even if its then method is wrapped', async () => {
  const answer = Promise.resolve(true)
  // oxlint-disable-next-line unicorn/no-thenable -- Instrument a native promise to check await semantics.
  void Object.defineProperty(answer, 'then', {
    value: () => {
      throw new Error('the wrapper is not needed to await this promise')
    },
  })
  const result = poll(() => 'done', {
    every: '1s',
    until: () => answer,
    signal: new AbortController().signal,
  })
  expect(await result).toBe('done')
})
