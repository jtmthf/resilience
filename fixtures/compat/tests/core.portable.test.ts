import * as cancellation from '@resilience/cancellation'
import * as core from '@resilience/core'
import * as execution from '@resilience/execution'
import * as policies from '@resilience/policies'
import * as schedule from '@resilience/schedule'
import * as time from '@resilience/time'
import { expect, it } from '@fixture/test-runner'
import { readReport } from './conditional-example.ts'
import { fetchGreeting } from './core-example.ts'
import { readPlan } from './fallback-example.ts'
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

it('composes a policy, schedules its waits and runs work with one import', async () => {
  const attempts: number[] = []
  const greeting = await fetchGreeting((attempt) => {
    attempts.push(attempt)
    if (attempt < 3) throw new Error('unavailable')
    return 'hello'
  })
  expect(greeting).toBe('hello')
  expect(attempts).toEqual([1, 2, 3])
})

it('stops at the attempt limit and preserves the original error', async () => {
  const errors: Error[] = []
  const result = fetchGreeting((attempt) => {
    const error = new Error(`unavailable ${attempt}`)
    errors.push(error)
    throw error
  })
  const caught = await result.catch((error: unknown) => error)
  expect(errors.length).toBe(3)
  expect(caught).toBe(errors[2])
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

it('collects errors from each replica through the core entry point', async () => {
  const caught = await readReplica(() => {
    throw new Error('offline')
  }).catch((error: unknown) => error)
  if (!(caught instanceof AggregateError)) throw new Error('Expected an aggregate')
  expect(caught.errors.length).toBe(3)
})
