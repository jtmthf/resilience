import { expect, it } from '@fixture/test-runner'
import { policy, custom, timeout, TimeoutError, type Policy } from '@resiliencejs/policies/next'
import { Deadline, Duration } from '@resiliencejs/time'
import { createVirtualClock } from '@resiliencejs/time/testing'
import { caught, withVirtualTime } from './virtual-time.js'

const passOn = custom((next) => next())

it.each<[string, Policy]>([
  ['alone', timeout('1s')],
  ['inside a step', policy(passOn, timeout('1s'))],
  ['around a step', policy(timeout('1s'), passOn)],
  ['around a longer one', policy(timeout('1s'), timeout('2s'))],
  ['inside a longer one', policy(timeout('2s'), timeout('1s'))],
  ['given as a Duration', timeout(Duration.seconds(1))],
  ['given as ISO text', timeout('PT1S')],
  ['given as a sum', timeout('0.5s 500ms')],
  ['given by a function', timeout(() => '1s')],
])('tells the caller on time and the truth about the work, %s', (_, list) =>
  withVirtualTime(async (time) => {
    for (const fails of [false, true]) {
      const startedAt = time.now()
      let signal: AbortSignal | undefined
      const error = new Error('late')
      const load = list.wrap(async (context) => {
        signal = context.signal
        await time.sleep(3_000, undefined)
        if (fails) throw error
        return 'late'
      })
      const call = load.start()
      let heardAt: number | undefined
      let stoppedAt: number | undefined
      const reason = caught(call.result).finally(() => (heardAt = time.now() - startedAt))
      const end = call.stopped.finally(() => (stoppedAt = time.now() - startedAt))
      await time.advance(5_000)
      expect([heardAt, stoppedAt]).toEqual([1_000, 3_000])
      expect(TimeoutError.is(await reason)).toBe(true)
      expect(await reason).toMatchObject({ message: 'The call timed out after 1000 ms' })
      expect(signal?.reason).toBe(await reason)
      expect(await end).toEqual(
        fails ? { status: 'rejected', reason: error } : { status: 'fulfilled', value: 'late' },
      )
      expect(time.pendingTimers).toBe(0)
    }
  }),
)

it('leaves the signal alone and no timer behind when the work is in time', () =>
  withVirtualTime(async (time) => {
    let signal: AbortSignal | undefined
    const error = new Error('down')
    const work = (context: { readonly signal: AbortSignal }) => {
      signal = context.signal
      return Promise.reject(error)
    }
    expect(await caught(policy(timeout('2s'), timeout('1s')).run(work))).toBe(error)
    await time.advance(0)
    expect(time.pendingTimers).toBe(0)
    expect(signal?.aborted).toBe(false)
  }))

it('asks a function for the limit each time the call gets there', () =>
  withVirtualTime(async (time) => {
    const limits = ['1s', '2s', undefined]
    let asked = 0
    const list = timeout(() => limits[asked++])
    const load = list.wrap(() => time.sleep(1_500, 'done'))
    const first = caught(load())
    await time.advance(1_500)
    expect(TimeoutError.is(await first)).toBe(true)
    for (const pendingTimers of [2, 1]) {
      const later = load()
      expect(time.pendingTimers).toBe(pendingTimers)
      await time.advance(1_500)
      expect(await later).toBe('done')
    }
    expect(asked).toBe(3)
  }))

it('replaces a deadline for the whole call with an outermost timeout', () =>
  withVirtualTime(async (time) => {
    const starts: number[] = []
    const again = custom(async (next, { signal }) => {
      for (;;) {
        try {
          return await next()
        } catch (error) {
          if (signal.aborted) throw error
        }
      }
    })
    const result = policy(timeout('5s'), again, timeout('2s')).run(() => {
      starts.push(time.now())
      return new Promise<never>(() => {})
    })
    const error = caught(result)
    await time.advance(10_000)
    expect(starts).toEqual([0, 2_000, 4_000])
    expect(await error).toMatchObject({ message: 'The call timed out after 5000 ms' })
    expect(time.pendingTimers).toBe(0)
  }))

it('replaces an existing deadline with a function that reads the time left', () =>
  withVirtualTime(async (time) => {
    const clock = createVirtualClock()
    const deadline = Deadline.after(Duration.seconds(3), clock)
    const list = timeout(() => deadline.remaining())
    clock.advanceBy(Duration.seconds(2))
    const error = caught(list.run(() => time.sleep(5_000, undefined)))
    await time.advance(1_000)
    expect(await error).toMatchObject({ message: 'The call timed out after 1000 ms' })

    clock.advanceBy(Duration.seconds(2))
    let calls = 0
    expect(TimeoutError.is(await caught(list.run(() => (calls += 1))))).toBe(true)
    expect(calls).toBe(0)
    expect(await timeout(() => Deadline.never.remaining()).run(() => 'no limit')).toBe('no limit')
  }))

it('starts nothing without time left', () =>
  withVirtualTime(async (time) => {
    let calls = 0
    const step = custom((next) => {
      calls += 1
      return next()
    })
    for (const list of [policy(timeout('0s'), step), policy(timeout('1s'), timeout('0s'), step)]) {
      const call = list.wrap(() => (calls += 1)).start()
      expect(TimeoutError.is(await caught(call.result))).toBe(true)
      expect(await call.stopped).toMatchObject({ status: 'rejected' })
    }
    expect(calls).toBe(0)
    expect(time.pendingTimers).toBe(0)
  }))

it('waits as long as it says, even beyond the longest timer of a host', () =>
  withVirtualTime(async (time) => {
    const day = 24 * 60 * 60 * 1_000
    const error = caught(timeout('60d').run(() => new Promise<never>(() => {})))
    let heardAt: number | undefined
    void error.then(() => (heardAt = time.now()))
    await time.advance(60 * day - 1)
    expect(heardAt).toBe(undefined)
    await time.advance(1)
    expect(TimeoutError.is(await error)).toBe(true)
    expect(time.pendingTimers).toBe(0)
  }))

it('reports a mistake in a fixed limit at once, and in a function to the caller', async () => {
  expect(() => timeout('soon')).toThrow(RangeError)
  const mistakes: readonly unknown[] = [5_000, null, {}]
  for (const mistake of mistakes) {
    expect(() => timeout(mistake as string)).toThrow(TypeError)
    const result = timeout(() => mistake as string).run(() => 'started')
    expect(await caught(result)).toBeInstanceOf(TypeError)
  }
  const error = new Error('no deadline')
  const asking = timeout(() => {
    throw error
  })
  expect(await caught(asking.run(() => 'started'))).toBe(error)
})

it('rounds a limit up, so that a short one still lets work start', async () => {
  expect(await timeout('1us').run(() => 'done')).toBe('done')
})

it('waits for the clock when the host fires a timer early', () =>
  withVirtualTime(async (time) => {
    const start = globalThis.setTimeout
    const startEarly = (callback: () => void, milliseconds: number) =>
      start(callback, Math.max(1, milliseconds - 1))
    Object.assign(globalThis, { setTimeout: startEarly })
    let heardAt: number | undefined
    const error = caught(timeout('1s').run(() => new Promise<never>(() => {})))
    void error.then(() => (heardAt = time.now()))
    await time.advance(2_000)
    expect(heardAt).toBe(1_000)
  }))
