import * as cancellation from '@resilience/cancellation'
import * as core from '@resilience/core'
import * as execution from '@resilience/execution'
import * as policies from '@resilience/policies'
import * as schedule from '@resilience/schedule'
import * as time from '@resilience/time'
import { createVirtualClock, type VirtualClock } from '@resilience/time/testing'
import { expect, it } from '@fixture/test-runner'
import { readReport } from './conditional-example.ts'
import { fetchGreeting } from './core-example.ts'
import { readPlan } from './fallback-example.ts'

/** Runs the example with this work, recording when each call starts and when the caller hears back. */
async function runGreeting(respond: (call: number, clock: VirtualClock) => Promise<Response>) {
  const clock = createVirtualClock()
  const now = () => Number(clock.monotonicNow().nanoseconds) / 1e6
  const starts: number[] = []
  const signals: AbortSignal[] = []
  const settling = fetchGreeting(
    (signal) => {
      signals.push(signal)
      return respond(starts.push(now()), clock)
    },
    // Full jitter halves each delay: 50 ms, then 100 ms.
    { time: clock, random: { next: () => 0.5 } },
  ).then(
    (response) => ({ response, error: undefined, settledAt: now() }),
    (error: unknown) => ({ response: undefined, error, settledAt: now() }),
  )
  await clock.advanceByAsync(time.Duration.seconds(20))
  return { ...(await settling), starts, signals }
}

it('retries failures and fulfilled overload responses with one import', async () => {
  const result = await runGreeting(async (call, clock) => {
    await clock.sleep(time.Duration.seconds(1))
    if (call === 1) throw new TypeError('connection reset')
    return new Response('hello', { status: call === 2 ? 503 : 200 })
  })
  expect(await result.response?.text()).toBe('hello')
  expect(result.starts).toEqual([0, 1050, 2150])
  expect(result.settledAt).toBe(3150)
})

it('returns other HTTP errors at once and the last overload response at the limit', async () => {
  for (const [status, starts] of [
    [404, [0]],
    [503, [0, 50, 150]],
  ] as const) {
    const responses: Response[] = []
    const result = await runGreeting(() => {
      const response = new Response(null, { status })
      responses.push(response)
      return Promise.resolve(response)
    })
    expect(result.starts).toEqual(starts)
    expect(result.response).toBe(responses.at(-1))
  }
})

it('stops at the attempt limit and preserves the original error', async () => {
  const errors: Error[] = []
  const result = await runGreeting((call) => {
    const error = new Error(`unavailable ${call}`)
    errors.push(error)
    return Promise.reject(error)
  })
  expect(errors.length).toBe(3)
  expect(result.error).toBe(errors[2])
})

it('gives each unanswered request two seconds and asks it to stop', async () => {
  const result = await runGreeting(() => new Promise(() => {}))
  expect(result.starts).toEqual([0, 2050, 4150])
  expect(result.settledAt).toBe(6150)
  expect(core.DeadlineExceededError.is(result.error)).toBe(true)
  expect(result.signals.map(({ aborted }) => aborted)).toEqual([true, true, true])
})

it('recovers with a cached value once the downstream policies fail', async () => {
  const offline = new Error('offline')
  const load = (): never => {
    throw offline
  }
  expect(await readPlan({ load, cache: () => Promise.resolve('team') })).toBe('team')
  expect(await readPlan({ load: () => 'enterprise', cache: load })).toBe('enterprise')
  // The provider's own failure reaches the outer constant.
  expect(await readPlan({ load, cache: load })).toBe('free')
})

it('runs only the branch chosen for each operation', async () => {
  const offline = new Error('offline')
  const fail = (): never => {
    throw offline
  }
  expect(await readReport('export', () => 'rows')).toBe('rows')
  expect(await readReport('preview', fail)).toBe(null)
  expect(await readReport('export', fail).catch((error: unknown) => error)).toBe(offline)
})

it('shares every runtime value with the package that defines it', () => {
  const direct = new Map<string, unknown>(
    [cancellation, execution, policies, schedule, time].flatMap((module) => Object.entries(module)),
  )
  const exported = Object.entries(core)
  expect(exported.length > 0).toBe(true)
  for (const [name, value] of exported) expect(value).toBe(direct.get(name))
})
