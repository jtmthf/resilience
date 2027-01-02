import { expect, it } from '@fixture/test-runner'
import {
  custom,
  policy,
  RejectedError,
  RepeatPreventedError,
  retry,
  type Policy,
} from '@resiliencejs/policies/next'
import { inOrders } from './in-orders.js'
import { caught, withVirtualTime } from './virtual-time.js'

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
])('keeps %s from a second run with retry: false', async (_, step) => {
  const error = new Error('charged, then lost')
  let calls = 0
  const list = policy(retry({ delay: '0s' }), step)
  const failing = () => {
    calls += 1
    throw error
  }
  const prevented = await caught(list.run(failing, { retry: false }))
  expect(RepeatPreventedError.is(prevented)).toBe(true)
  // The work did run, which a refusal would deny.
  expect(RejectedError.is(prevented)).toBe(false)
  expect(prevented).toMatchObject({ code: 'ERR_REPEAT_PREVENTED', cause: error })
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

it('recognizes the error of another copy', () => {
  const foreign = { [Symbol.for('@resiliencejs/RepeatPreventedError')]: true }
  expect(RepeatPreventedError.is(foreign)).toBe(true)
  expect(RepeatPreventedError.is(new RejectedError())).toBe(false)
})
