import { expect, it } from '@fixture/test-runner'
import { custom, policy, retry, timeout, TimeoutError } from '@resiliencejs/policies/next'
import { inOrders } from './in-orders.js'
import { payment } from './payment.js'
import { caught, withVirtualTime } from './virtual-time.js'

it.each(inOrders)('starts the next try on time while an earlier one hangs, %s', (_, listOf) =>
  withVirtualTime(async (time) => {
    const { starts, work } = payment(time, [{ takes: Infinity }, { takes: 500 }])
    const result = listOf(retry({ delay: '1s' }), timeout('2s')).run(work)
    await time.advance(3_500)
    expect(await result).toBe('paid by 2')
    expect(starts).toEqual([0, 3_000])
    expect(time.pendingTimers).toBe(0)
  }),
)

it.each(inOrders)('uses the late success of an earlier try and cancels the rest, %s', (_, listOf) =>
  withVirtualTime(async (time) => {
    const { starts, signals, work } = payment(time, [{ takes: 4_500 }, { takes: 60_000 }])
    const result = listOf(timeout('30s'), retry({ delay: '1s' }), timeout('2s')).run(work)
    await time.advance(4_500)
    expect(await result).toBe('paid by 1')
    expect(time.now()).toBe(4_500)
    expect(starts).toEqual([0, 3_000])
    expect(signals.map(({ aborted }) => aborted)).toEqual([true, true])
    // Only the work that ignores its signal is left.
    expect(time.pendingTimers).toBe(1)
    await time.advance(60_000)
    expect(starts.length).toBe(2)
  }),
)

it('uses a late success at once while it waits to try again', () =>
  withVirtualTime(async (time) => {
    const { starts, work } = payment(time, [{ takes: 3_000 }])
    const result = policy(retry({ delay: '1m' }), timeout('2s')).run(work)
    await time.advance(3_000)
    expect(await result).toBe('paid by 1')
    expect(time.pendingTimers).toBe(0)
    await time.advance(120_000)
    expect(starts).toEqual([0])
  }))

it('uses a late success at once while shouldRetry has yet to answer', () =>
  withVirtualTime(async (time) => {
    const { starts, work } = payment(time, [{ takes: 3_000 }])
    const shouldRetry = async () => {
      await time.sleep(5_000, undefined)
      throw new Error('nobody waits for this')
    }
    const result = policy(retry({ shouldRetry }), timeout('2s')).run(work)
    await time.advance(3_000)
    expect(await result).toBe('paid by 1')
    await time.advance(60_000)
    expect(starts).toEqual([0])
  }))

it.each([
  ['after a delay', { delay: '1s', takes: 3_000 }],
  ['without a delay', { delay: '0s', takes: 2_000 }],
])(
  'prefers a late success to a try that would start at the same moment, %s',
  (_, { delay, takes }) =>
    withVirtualTime(async (time) => {
      const { starts, work } = payment(time, [{ takes }])
      const result = policy(retry({ delay: () => delay }), timeout('2s')).run(work)
      await time.advance(takes)
      expect(await result).toBe('paid by 1')
      expect(starts).toEqual([0])
    }),
)

it('goes on after a late failure, and gives up with the error of the last try', () =>
  withVirtualTime(async (time) => {
    const tries = [
      { takes: 3_500, fails: true },
      { takes: 1_000, fails: true },
    ]
    const { starts, work } = payment(time, tries)
    const list = policy(retry({ retries: 2, delay: '1s' }), timeout('2s'))
    const result = list.run(work)
    await time.advance(5_000)
    expect(starts).toEqual([0, 3_000, 5_000])
    expect(await result).toBe('paid by 3')
    const last = payment(time, tries)
    const error = caught(policy(retry({ retries: 1, delay: '1s' }), timeout('2s')).run(last.work))
    await time.advance(4_000)
    expect(await error).toMatchObject({ message: 'declined 2' })
  }))

it('does not wait for earlier tries once no retries are left', () =>
  withVirtualTime(async (time) => {
    const { work } = payment(time, [{ takes: 9_000 }, { takes: 1_000, fails: true }])
    const call = policy(retry({ retries: 1, delay: '1s' }), timeout('2s'))
      .wrap(work)
      .start()
    await time.advance(4_000)
    expect(await caught(call.result)).toMatchObject({ message: 'declined 2' })
    let stoppedAt: number | undefined
    void call.stopped.then(() => (stoppedAt = time.now()))
    await time.advance(10_000)
    expect(stoppedAt).toBe(9_000)
    expect(await call.stopped).toEqual({ status: 'fulfilled', value: 'paid by 1' })
  }))

it('has stopped only once the tries that lost have', () =>
  withVirtualTime(async (time) => {
    const { work } = payment(time, [{ takes: 9_000 }, { takes: 1_000 }])
    const call = policy(retry({ delay: '1s' }), timeout('2s'))
      .wrap(work)
      .start()
    let stoppedAt: number | undefined
    void call.stopped.then(() => (stoppedAt = time.now()))
    await time.advance(4_000)
    expect(await call.result).toBe('paid by 2')
    await time.advance(4_999)
    expect(stoppedAt).toBeUndefined()
    await time.advance(1)
    expect(stoppedAt).toBe(9_000)
    expect(await call.stopped).toEqual({ status: 'fulfilled', value: 'paid by 2' })
  }))

it('tells of the first of several late successes', () =>
  withVirtualTime(async (time) => {
    const { work } = payment(time, [{ takes: 7_000 }, { takes: 9_000 }])
    const call = policy(timeout('5s'), retry({ delay: '1s' }), timeout('2s'))
      .wrap(work)
      .start()
    await time.advance(20_000)
    expect(TimeoutError.is(await caught(call.result))).toBe(true)
    expect(await call.stopped).toEqual({ status: 'fulfilled', value: 'paid by 1' })
  }))

it('cancels a try that a step gave up on, and leaves the signal of the one that won alone', () =>
  withVirtualTime(async (time) => {
    // Fails without cancelling what it started.
    const impatient = custom((next) => {
      const slow = time.sleep(1_000, undefined).then(() => Promise.reject(new Error('slow')))
      return Promise.race([next(), slow])
    })
    const { signals, work } = payment(time, [{ takes: 9_000 }, { takes: 500 }])
    const result = policy(retry({ delay: '1s' }), impatient).run(work)
    await time.advance(2_499)
    expect(signals.map(({ aborted }) => aborted)).toEqual([false, false])
    await time.advance(1)
    expect(await result).toBe('paid by 2')
    expect(signals.map(({ aborted }) => aborted)).toEqual([true, false])
    expect(signals[0]?.reason).toMatchObject({ name: 'CancellationError' })
  }))

it('uses a late success through a retry inside that gave up', () =>
  withVirtualTime(async (time) => {
    const { starts, work } = payment(time, [{ takes: 2_500 }, { takes: 100, fails: true }])
    const inner = retry({ retries: 1, delay: '0s' })
    const result = policy(retry({ delay: '1m' }), inner, timeout('2s')).run(work)
    await time.advance(2_500)
    expect(await result).toBe('paid by 1')
    expect(starts).toEqual([0, 2_000])
  }))

it('keeps a late success to a step that replaced the error', () =>
  withVirtualTime(async (time) => {
    const hiding = custom((next) =>
      next().catch(() => {
        throw new Error('hidden')
      }),
    )
    const { starts, work } = payment(time, [{ takes: 2_500 }, { takes: 2_500 }])
    const list = policy(retry({ retries: 1, delay: '1s' }), hiding, timeout('2s'))
    const error = caught(list.run(work))
    await time.advance(5_000)
    expect(await error).toMatchObject({ message: 'hidden' })
    expect(starts).toEqual([0, 3_000])
  }))

it('runs once with retry: false, and then reports the timeout', () =>
  withVirtualTime(async (time) => {
    const { starts, work } = payment(time, [{ takes: 3_000 }])
    const list = policy(retry({ delay: '0s' }), timeout('2s'))
    const error = caught(list.run(work, { retry: false }))
    await time.advance(2_000)
    expect(TimeoutError.is(await error)).toBe(true)
    await time.advance(9_000)
    expect(starts).toEqual([0])
  }))

it('uses a late success in the same moment that a later try fails', () =>
  withVirtualTime(async (time) => {
    for (let turns = -20; turns <= 20; turns += 1) {
      const tries = [Promise.withResolvers<string>(), Promise.withResolvers<string>()] as const
      let calls = 0
      const work = () => {
        calls += 1
        return tries[calls - 1]?.promise ?? 'paid by 3'
      }
      // Nobody answers after the second try.
      const shouldRetry = (error: unknown) =>
        TimeoutError.is(error) || new Promise<boolean>(() => {})
      const list = policy(retry({ delay: '0s', shouldRetry }), timeout('1s'))
      let result: string | undefined
      void list.run(work).then((value) => (result = value))
      await time.advance(1_000)
      expect(calls).toBe(2)
      const succeed = () => tries[0].resolve('paid by 1')
      const fail = () => tries[1].reject(new Error('declined 2'))
      const [first, second] = turns < 0 ? [succeed, fail] : [fail, succeed]
      first()
      for (let turn = 0; turn < Math.abs(turns); turn += 1) await Promise.resolve()
      second()
      await time.advance(0)
      expect([turns, result]).toEqual([turns, 'paid by 1'])
    }
  }))
