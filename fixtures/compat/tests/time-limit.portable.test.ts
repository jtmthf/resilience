import { expect, it } from '@fixture/test-runner'
import { policy, timeout, TimeoutError } from '@resiliencejs/policies/next'
import { counting, customerLoader, nameOf } from './time-limit-example.ts'

it('loads a customer with the inputs of the wrapped function', async () => {
  const load = customerLoader((path, signal) =>
    Promise.resolve({ id: path, name: `aborted: ${signal.aborted}` }),
  )
  expect(await load('7')).toEqual({ id: '/customers/7', name: 'aborted: false' })
  expect(await nameOf(load, '7')).toBe('aborted: false')
  expect(await nameOf(() => Promise.reject(new TimeoutError()), '7')).toBe('unknown')
})

it('counts work until it has really stopped', async () => {
  const { step, running } = counting()
  const work = Promise.withResolvers<string>()
  const call = policy(step, timeout('1ms'))
    .wrap(() => work.promise)
    .start()
  expect(TimeoutError.is(await call.result.catch((error: unknown) => error))).toBe(true)
  expect(running()).toBe(1)
  work.resolve('late')
  expect(await call.stopped).toEqual({ status: 'fulfilled', value: 'late' })
  expect(running()).toBe(0)
})
