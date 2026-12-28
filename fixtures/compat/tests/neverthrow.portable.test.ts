import { expect, it } from '@fixture/test-runner'
import { errAsync, okAsync } from 'neverthrow'
import { greet } from './neverthrow-example.ts'

it('greets through the built package', async () => {
  let calls = 0
  const flaky = () => {
    calls += 1
    return calls === 1 ? errAsync({ kind: 'unavailable' } as const) : okAsync({ name: 'Ada' })
  }
  expect(await greet(flaky)).toBe('Hello, Ada')
  expect(calls).toBe(2)
  expect(await greet(() => errAsync({ kind: 'not-found' }))).toBe('Who is that?')
  expect(await greet(() => errAsync({ kind: 'unavailable' }))).toBe('Try again later')
})
