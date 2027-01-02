import { expect, it } from '@fixture/test-runner'
import {
  custom,
  policy,
  RejectedError,
  retry,
  timeout,
  TimeoutError,
} from '@resiliencejs/policies/next'
import { inOrders } from './in-orders.js'
import { payment } from './payment.js'
import { caught, withVirtualTime } from './virtual-time.js'

it.each(inOrders)(
  'replaces onOutstanding: wait, which used a late success without a second run, %s',
  (_, listOf) =>
    withVirtualTime(async (time) => {
      const { starts, work } = payment(time, [{ takes: 5_000 }])
      const result = listOf(retry({ delay: '0s', overlap: false }), timeout('1s')).run(work)
      await time.advance(5_000)
      expect(await result).toBe('paid by 1')
      expect(time.now()).toBe(5_000)
      expect(starts).toEqual([0])
      expect(time.pendingTimers).toBe(0)
    }),
)

it('starts the next try after the usual delay once the earlier one has failed late', () =>
  withVirtualTime(async (time) => {
    const asked: unknown[] = []
    const delays: unknown[] = []
    const { starts, work } = payment(time, [{ takes: 5_000, fails: true }, { takes: 500 }])
    const list = policy(
      retry({
        overlap: false,
        shouldRetry: (error) => asked.push(error) > 0,
        delay(error) {
          delays.push(error)
          return '2s'
        },
      }),
      timeout('1s'),
    )
    const result = list.run(work)
    await time.advance(7_500)
    expect(await result).toBe('paid by 2')
    expect(starts).toEqual([0, 7_000])
    // Work that stops when asked often fails with an error that says less than the timeout.
    expect(asked.map((error) => TimeoutError.is(error))).toEqual([true])
    expect(delays).toEqual(asked)
  }))

it('never runs two tries at once, and waits for the last one too', () =>
  withVirtualTime(async (time) => {
    const late = { takes: 3_000, fails: true }
    const list = policy(retry({ retries: 2, delay: '0s', overlap: false }), timeout('1s'))
    const { starts, work } = payment(time, [late, late, late])
    const error = caught(list.run(work))
    await time.advance(8_999)
    expect(starts).toEqual([0, 3_000, 6_000])
    expect(time.pendingTimers).toBe(1)
    await time.advance(1)
    expect(TimeoutError.is(await error)).toBe(true)
    const lucky = payment(time, [late, late, { takes: 3_000 }])
    const result = list.run(lucky.work)
    await time.advance(9_000)
    expect(await result).toBe('paid by 3')
  }))

it.each(['an enclosing timeout', 'the caller'])('lets %s end the wait for a hung try', (by) =>
  withVirtualTime(async (time) => {
    const controller = new AbortController()
    const { starts, work } = payment(time, [{ takes: Infinity }])
    const list = policy(timeout('5s'), retry({ overlap: false }), timeout('1s'))
    const error = caught(list.run(work, { signal: controller.signal }))
    await time.advance(3_000)
    if (by === 'the caller') controller.abort('left')
    else await time.advance(2_000)
    if (by === 'the caller') expect(await error).toBe('left')
    else expect(TimeoutError.is(await error)).toBe(true)
    await time.advance(60_000)
    expect(starts).toEqual([0])
    expect(time.pendingTimers).toBe(0)
  }),
)

it('does not wait if the error ends the call', () =>
  withVirtualTime(async (time) => {
    const list = policy(
      retry({ retries: 0, overlap: false, shouldRetry: (error) => !TimeoutError.is(error) }),
      timeout('1s'),
    )
    const first = caught(list.run(payment(time, [{ takes: 5_000 }]).work))
    const second = caught(
      policy(retry({ overlap: false }), timeout('1s')).run(payment(time, [{ takes: 5_000 }]).work, {
        retry: false,
      }),
    )
    await time.advance(1_000)
    expect(TimeoutError.is(await first)).toBe(true)
    expect(TimeoutError.is(await second)).toBe(true)
    const refusing = custom((next) => {
      void next()
      throw new RejectedError()
    })
    const third = policy(retry({ overlap: false }), refusing).run(() => new Promise(() => {}))
    expect(RejectedError.is(await caught(third))).toBe(true)
  }))

it('waits for everything that a step has started', () =>
  withVirtualTime(async (time) => {
    // Gives the caller the first failure and leaves the other copy running.
    const copying = custom((next) => Promise.all([next(), next()]).then(([first]) => first))
    const { starts, work } = payment(time, [{ takes: 1_000, fails: true }, { takes: 4_000 }])
    const result = policy(retry({ delay: '1s', overlap: false }), copying).run(work)
    await time.advance(5_000)
    expect(await result).toBe('paid by 3')
    expect(starts).toEqual([0, 0, 5_000, 5_000])
  }))

it('goes on without a pause after tries that have stopped', () =>
  withVirtualTime(async (time) => {
    const failing = { takes: 1_000, fails: true }
    const { starts, work } = payment(time, [failing, failing])
    const result = retry({ delay: '0s', overlap: false }).run(work)
    await time.advance(2_000)
    expect(await result).toBe('paid by 3')
    expect(starts).toEqual([0, 1_000, 2_000])
  }))

it('does not ask whether to go on once the last try has failed and stopped', async () => {
  let asked = 0
  const shouldRetry = () => (asked += 1) > 0
  const list = retry({ retries: 0, overlap: false, shouldRetry })
  const error = new Error('down')
  expect(await caught(list.run(() => Promise.reject(error)))).toBe(error)
  expect(asked).toBe(0)
})
