import * as cancellation from '@resiliencejs/cancellation'
import * as core from '@resiliencejs/core'
import * as execution from '@resiliencejs/execution'
import * as policies from '@resiliencejs/policies'
import * as schedule from '@resiliencejs/schedule'
import * as sync from '@resiliencejs/sync'
import * as time from '@resiliencejs/time'
import { createVirtualClock, type VirtualClock } from '@resiliencejs/time/testing'
import { expect, it } from '@fixture/test-runner'
import { readCatalog } from './catalog-example.ts'
import { readReport } from './conditional-example.ts'
import { fetchGreeting } from './core-example.ts'
import { readPlan } from './fallback-example.ts'
import { pay } from './outstanding-example.ts'
import { waitForJob } from './poll-example.ts'
import {
  countDeleted,
  lastLines,
  purgeExpired,
  reportHealth,
  sampleLatency,
} from './repeat-example.ts'
import { loadConfig, readReplica } from './retry-example.ts'

it('stops unlimited configuration retries on worker shutdown', async () => {
  const controller = new AbortController()
  const reason = new Error('shutdown')
  const result = loadConfig(() => Promise.reject(new Error('offline')), controller.signal)
  await new Promise<void>((resolve) => {
    setTimeout(resolve, 0)
  })
  controller.abort(reason)
  expect(await result.catch((error: unknown) => error)).toBe(reason)
})

type Reply = Awaited<ReturnType<Parameters<typeof fetchGreeting>[0]>>
type Respond = (request: {
  readonly call: number
  readonly signal: AbortSignal
  readonly clock: VirtualClock
}) => Promise<Reply>

// Hosts read a real body outside virtual time.
const response = (status: number, body: string): Reply => ({
  status,
  text: () => Promise.resolve(body),
})

/** Runs the example, recording when each call starts and when the caller hears back. */
async function runGreeting(respond: Respond) {
  const clock = createVirtualClock()
  const now = () => Number(clock.monotonicNow().nanoseconds) / 1e6
  const starts: number[] = []
  const signals: AbortSignal[] = []
  const result = fetchGreeting(
    (signal) => {
      signals.push(signal)
      return respond({ call: starts.push(now()), signal, clock })
    },
    // Full jitter halves each delay: 50 ms, then 100 ms.
    { time: clock, random: { next: () => 0.5 } },
  )
  const settling = result.then(now, now)
  await clock.advanceByAsync(time.Duration.seconds(20))
  return { result, settledAt: await settling, starts, signals }
}

it('retries failures and fulfilled overload responses with one import', async () => {
  const { result, starts, settledAt } = await runGreeting(async ({ call, clock }) => {
    await clock.sleep(time.Duration.seconds(1))
    if (call === 1) throw new TypeError('connection reset')
    return response(call === 2 ? 503 : 200, `reply ${call}`)
  })
  expect(await result).toEqual({ status: 200, body: 'reply 3' })
  expect(starts).toEqual([0, 1050, 2150])
  expect(settledAt).toBe(3150)
})

it('returns other HTTP errors at once and the last overload response at the limit', async () => {
  for (const [status, expected] of [
    [404, [0]],
    [503, [0, 50, 150]],
  ] as const) {
    const { result, starts } = await runGreeting(({ call }) =>
      Promise.resolve(response(status, `reply ${call}`)),
    )
    expect(starts).toEqual(expected)
    expect(await result).toEqual({ status, body: `reply ${expected.length}` })
  }
})

it('reads a body that arrives after its headers within the same two seconds', async () => {
  for (const [seconds, expected] of [
    [1, { starts: [0], settledAt: 1000 }],
    [3, { starts: [0, 2050, 4150], settledAt: 6150 }],
  ] as const) {
    const run = await runGreeting(({ signal, clock }) =>
      Promise.resolve({
        status: 200,
        // Like Fetch, the signal also ends a body that is still arriving.
        text: async () => {
          await clock.sleep(time.Duration.seconds(seconds), signal)
          return 'hello'
        },
      }),
    )
    expect(run).toMatchObject(expected)
    const reply = await run.result.catch((error: unknown) => core.DeadlineExceededError.is(error))
    expect(reply).toEqual(seconds === 1 ? { status: 200, body: 'hello' } : true)
  }
})

it('stops at the attempt limit and preserves the original error', async () => {
  const errors: Error[] = []
  const { result } = await runGreeting(({ call }) => {
    const error = new Error(`unavailable ${call}`)
    errors.push(error)
    return Promise.reject(error)
  })
  expect(errors.length).toBe(3)
  expect(await result.catch((error: unknown) => error)).toBe(errors[2])
})

it('gives each unanswered request two seconds and asks it to stop', async () => {
  const { result, starts, settledAt, signals } = await runGreeting(() => new Promise(() => {}))
  expect(starts).toEqual([0, 2050, 4150])
  expect(settledAt).toBe(6150)
  const error = await result.catch((caught: unknown) => caught)
  expect(core.DeadlineExceededError.is(error)).toBe(true)
  expect(signals.map(({ aborted }) => aborted)).toEqual([true, true, true])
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

it('accepts a payment that succeeds after its timeout without submitting it again', async () => {
  const clock = createVirtualClock()
  const keys: string[] = []
  const receipt = pay(
    {
      orderId: 'order-1',
      async submit(key) {
        keys.push(key)
        await clock.sleep(time.Duration.seconds(8))
        return 'paid'
      },
    },
    { runtime: { time: clock } },
  )
  await clock.advanceByAsync(time.Duration.seconds(8))
  expect(await receipt).toBe('paid')
  expect(keys).toEqual(['order-1'])
})

it('shares every runtime value with the package that defines it', () => {
  const direct = new Map<string, unknown>(
    [cancellation, execution, policies, schedule, sync, time].flatMap((module) =>
      Object.entries(module),
    ),
  )
  const exported = Object.entries(core)
  expect(exported.length > 0).toBe(true)
  for (const [name, value] of exported) expect(value).toBe(direct.get(name))
})

it('collects errors from each replica through the core entry point', async () => {
  const caught = await readReplica(() => {
    throw new Error('offline')
  }).catch((error: unknown) => error)
  if (!(caught instanceof AggregateError)) throw new Error('Expected an aggregate')
  expect(caught.errors.length).toBe(3)
})

it('deletes batches until one is empty, waiting after each', async () => {
  const clock = createVirtualClock()
  const remaining = [500, 120, 0]
  const starts: number[] = []
  const last = purgeExpired(
    async () => {
      starts.push(Number(clock.monotonicNow().nanoseconds) / 1e6)
      await clock.sleep(time.Duration.milliseconds(50))
      return remaining.shift() ?? 0
    },
    { runtime: { time: clock } },
  )
  await clock.advanceByAsync(time.Duration.seconds(1))
  expect(await last).toBe(0)
  expect(starts).toEqual([0, 150, 300])
})

it('totals the rows removed across batches', async () => {
  const batches = [7, 3, 0]
  expect(await countDeleted(() => Promise.resolve(batches.shift() ?? 0))).toBe(10)
})

it('collects every sample, or only the last lines of a job', async () => {
  const clock = createVirtualClock()
  const options = { runtime: { time: clock } }
  const latencies = [12, 9, 30, 11, 10]
  const samples = sampleLatency(() => Promise.resolve(latencies.shift() ?? 0), options)
  const lines = ['queued', 'building', 'testing', 'publishing', 'done']
  const last = lastLines(() => Promise.resolve(lines.shift() ?? 'done'), options)
  await clock.advanceByAsync(time.Duration.seconds(4))
  expect(await samples).toEqual([12, 9, 30, 11, 10])
  expect(await last).toEqual(['testing', 'publishing', 'done'])
})

it('stops unlimited health checks on shutdown', async () => {
  const controller = new AbortController()
  const reason = new Error('shutdown')
  let checks = 0
  const result = reportHealth(() => {
    checks++
    return Promise.resolve()
  }, controller.signal)
  await new Promise<void>((resolve) => {
    setTimeout(resolve, 0)
  })
  controller.abort(reason)
  expect(await result.catch((error: unknown) => error)).toBe(reason)
  expect(checks).toBe(1)
})

it('polls a job, recovering a failed check within one observation', async () => {
  const clock = createVirtualClock()
  const replies = ['queued', new Error('offline'), 'running', 'done'] as const
  let calls = 0
  const result = waitForJob(
    () => {
      const reply = replies[calls++]
      return reply instanceof Error ? Promise.reject(reply) : Promise.resolve(reply ?? 'done')
    },
    { runtime: { time: clock } },
  )
  await clock.advanceByAsync(time.Duration.seconds(10))
  expect(await result).toBe('done')
  expect(calls).toBe(4)
})

it('reports the last status when polling is exhausted', async () => {
  const clock = createVirtualClock()
  const result = waitForJob(() => Promise.resolve('running'), { runtime: { time: clock } })
  await clock.advanceByAsync(time.Duration.minutes(3))
  expect(await result).toBe('still running after 30 checks')
})

it('ends polling at the deadline when each check is slow', async () => {
  const clock = createVirtualClock()
  const result = waitForJob(
    async () => {
      await clock.sleep(time.Duration.seconds(4))
      return 'running'
    },
    { runtime: { time: clock } },
  )
  await clock.advanceByAsync(time.Duration.minutes(3))
  expect(await result).toBe('still running when time ran out')
})

it('shows how two layers of retry multiply calls to an unavailable dependency', async () => {
  const offline = new Error('offline')
  let calls = 0
  const events: string[] = []
  const result = readCatalog(
    () => {
      calls++
      throw offline
    },
    {
      onEvent({ type }) {
        if (type === 'attempt.started' || type === 'policy.custom.catalog.finished')
          events.push(type)
      },
    },
  )
  expect(await result.catch((error: unknown) => error)).toBe(offline)
  expect(calls).toBe(6)
  expect(events).toEqual([
    'attempt.started',
    'attempt.started',
    'attempt.started',
    'policy.custom.catalog.finished',
    'attempt.started',
    'attempt.started',
    'attempt.started',
    'policy.custom.catalog.finished',
  ])
})

it('exposes only the selected synchronization primitives through core', () => {
  expect(
    Object.keys(sync)
      .filter((name) => Object.hasOwn(core, name))
      .sort(),
  ).toEqual(['Mutex', 'Permit', 'Semaphore', 'Singleflight', 'TaskGroup', 'withTaskGroup'])
})
