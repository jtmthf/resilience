import { expect, it } from '@fixture/test-runner'
import { compose, deadline, immediate, operation, readOnly, retry } from '@resiliencejs/core'
import { createVirtualClock } from '@resiliencejs/time/testing'
import { err, ok, okAsync, type Result, type ResultAsync } from 'neverthrow'
import { executeResult } from '../src/index.js'

const options = {
  pipeline: retry(),
  retryable: () => true,
  semantics: readOnly(),
  runtime: { time: createVirtualClock() },
}

it('returns the value of an ok from each form of work', async () => {
  type Counted = Result<number, never>
  const forms: (() => Counted | ResultAsync<number, never> | Promise<Counted>)[] = [
    () => ok(1),
    () => okAsync(1),
    () => Promise.resolve(ok(1)),
  ]
  for (const work of forms) {
    for (const pipeline of [retry(), compose(deadline('1s'), retry())]) {
      const result = await executeResult(work, { ...options, pipeline })
      expect(result.isOk() && result.value).toBe(1)
    }
    const declared = await executeResult(operation(work, readOnly()), {
      pipeline: retry(),
      retryable: () => true,
    })
    expect(declared.isOk() && declared.value).toBe(1)
  }
})

it('returns an err that is not retryable after one call, unchanged', async () => {
  const missing = err({ kind: 'not-found' })
  let calls = 0
  const work = () => {
    calls += 1
    return missing
  }
  expect(await executeResult(work, { ...options, retryable: () => false })).toBe(missing)
  expect(calls).toBe(1)
})

it('retries a retryable err until the work returns an ok', async () => {
  const seen: unknown[] = []
  let calls = 0
  const result = await executeResult(
    () => {
      calls += 1
      return calls < 3 ? err(`busy ${calls}`) : ok('ready')
    },
    {
      ...options,
      pipeline: retry({ schedule: immediate() }),
      retryable: (error) => seen.push(error) > 0,
    },
  )
  expect(result.isOk() && result.value).toBe('ready')
  expect(seen).toEqual(['busy 1', 'busy 2'])
})
