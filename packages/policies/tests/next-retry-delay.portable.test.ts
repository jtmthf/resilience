import { expect, it } from '@fixture/test-runner'
import { retry, type RetryDelay } from '@resiliencejs/policies/next'
import { exponential, fixed, fullJitter, linear } from '@resiliencejs/schedule'
import { Duration } from '@resiliencejs/time'
import { caught, withVirtualTime, type VirtualTime } from './virtual-time.js'

async function startsWith(
  time: VirtualTime,
  { delay, takes = 0 }: { delay: RetryDelay; takes?: number },
): Promise<number[]> {
  const startedAt = time.now()
  const starts: number[] = []
  const error = caught(
    retry({ retries: 4, delay }).run(async () => {
      starts.push(time.now() - startedAt)
      if (takes > 0) await time.sleep(takes, undefined)
      throw new Error(`down ${starts.length}`)
    }),
  )
  await time.advance(3_600_000)
  expect(await error).toMatchObject({ message: `down ${starts.length}` })
  return starts
}

it.each<[string, { delay: RetryDelay; starts: number[] }]>([
  ['duration text', { delay: '2s', starts: [0, 2_000, 4_000, 6_000, 8_000] }],
  ['a Duration', { delay: Duration.seconds(1), starts: [0, 1_000, 2_000, 3_000, 4_000] }],
  [
    'a function',
    { delay: (_, attempt) => `${attempt}s`, starts: [0, 1_000, 3_000, 6_000, 10_000] },
  ],
  ['exponential', { delay: exponential('1s'), starts: [0, 1_000, 3_000, 7_000, 15_000] }],
  [
    'exponential with a maximum',
    { delay: exponential('1s', { maximum: '2s' }), starts: [0, 1_000, 3_000, 5_000, 7_000] },
  ],
  [
    'another schedule',
    {
      delay: linear({ initial: '1s', increment: '2s' }),
      starts: [0, 1_000, 4_000, 9_000, 16_000],
    },
  ],
  ['a schedule that stops', { delay: fixed('1s').limit(2), starts: [0, 1_000, 2_000] }],
  [
    'a schedule for some errors',
    { delay: fixed('1s').while(({ input }) => String(input).endsWith('1')), starts: [0, 1_000] },
  ],
])('waits as long as %s says, anew for every call', (_, { delay, starts }) =>
  withVirtualTime(async (time) => {
    expect(await startsWith(time, { delay })).toEqual(starts)
    expect(await startsWith(time, { delay })).toEqual(starts)
    expect(time.pendingTimers).toBe(0)
  }),
)

it('keeps the jitter of a schedule', () =>
  withVirtualTime(async (time) => {
    const { random } = Math
    const samples = [0.5, 0.25, 0, 0.75]
    Object.assign(Math, { random: () => samples.shift() })
    try {
      const starts = await startsWith(time, { delay: exponential('1s').jittered(fullJitter()) })
      expect(starts).toEqual([0, 500, 1_000, 1_000, 7_000])
    } finally {
      Object.assign(Math, { random })
    }
  }))

it('measures the time limit of a schedule from the start of the call', () =>
  withVirtualTime(async (time) => {
    const delay = fixed('1s').limitElapsed('6s')
    // The second failure comes after 5 s, or 3 s after the first.
    expect(await startsWith(time, { delay, takes: 2_000 })).toEqual([0, 3_000])
    expect(await startsWith(time, { delay, takes: 2_000 })).toEqual([0, 3_000])
  }))

it('tells a delay function which error came after how many attempts', () =>
  withVirtualTime(async (time) => {
    class BusyError extends Error {
      readonly retryAfter = '3s'
    }
    const errors = [new BusyError(), new Error('down'), new BusyError()]
    const seen: unknown[] = []
    const delay = (error: unknown, attempt: number) => {
      seen.push([error, attempt])
      return error instanceof BusyError ? error.retryAfter : '1s'
    }
    const starts: number[] = []
    const error = caught(
      retry({ delay }).run(() => {
        const next = errors[starts.length]
        starts.push(time.now())
        throw next
      }),
    )
    await time.advance(10_000)
    expect(await error).toBe(errors[2])
    expect(starts).toEqual([0, 3_000, 4_000])
    expect(seen).toEqual([
      [errors[0], 1],
      [errors[1], 2],
    ])
  }))

it('reports a mistake in a fixed delay at once, and in a function to the caller', async () => {
  expect(() => retry({ delay: 'soon' })).toThrow(RangeError)
  const mistakes: readonly unknown[] = [5_000, null, {}]
  for (const mistake of mistakes) {
    expect(() => retry({ delay: mistake as string })).toThrow(TypeError)
    const failing = retry({ delay: () => mistake as string }).run(() => {
      throw new RangeError('down')
    })
    expect(await caught(failing)).toBeInstanceOf(TypeError)
  }
})

it('waits as long as it says, even beyond the longest timer of a host', () =>
  withVirtualTime(async (time) => {
    const day = 24 * 60 * 60 * 1_000
    let calls = 0
    const result = retry({ delay: '60d' }).run(() => {
      calls += 1
      if (calls === 1) throw new Error('down')
    })
    await time.advance(60 * day - 1)
    expect(calls).toBe(1)
    await time.advance(1)
    await result
    expect(calls).toBe(2)
  }))
