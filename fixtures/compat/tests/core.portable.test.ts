import * as cancellation from '@resilience/cancellation'
import * as core from '@resilience/core'
import * as execution from '@resilience/execution'
import * as policies from '@resilience/policies'
import * as schedule from '@resilience/schedule'
import * as time from '@resilience/time'
import { systemTimeSource } from '@resilience/time/system'
import { expect, it } from '@fixture/test-runner'
import { fetchGreeting } from './core-example.ts'
import { readPlan } from './fallback-example.ts'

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

it('stops when the schedule does and preserves the original error', async () => {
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

it('limits directly executed work by operation start or an existing deadline', async () => {
  let calls = 0
  for (const limit of ['0s', core.Deadline.after(core.Duration.zero, systemTimeSource)]) {
    const outcome = await core.deadline(limit).executeOutcome(() => ++calls)
    expect(outcome.kind).toBe('timeout')
  }
  expect(calls).toBe(0)
  expect(await core.deadline('1m').execute(() => 'in time')).toBe('in time')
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

it('shares every runtime value with the package that defines it', () => {
  const direct = new Map<string, unknown>(
    [cancellation, execution, policies, schedule, time].flatMap((module) => Object.entries(module)),
  )
  const exported = Object.entries(core)
  expect(exported.length > 0).toBe(true)
  for (const [name, value] of exported) expect(value).toBe(direct.get(name))
})
