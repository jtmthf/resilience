import { expect, it } from '@fixture/test-runner'
import { UserDirectory, type User } from './singleflight-example.ts'

/** A directory whose requests wait for the test to answer them. */
function open() {
  const requests: { readonly id: string; readonly reply: PromiseWithResolvers<User> }[] = []
  const directory = new UserDirectory((id, signal) => {
    signal.throwIfAborted()
    const reply = Promise.withResolvers<User>()
    requests.push({ id, reply })
    return reply.promise
  })
  return { directory, requests, requested: () => requests.map(({ id }) => id) }
}

const ada: User = { id: 'ada', name: 'Ada' }

it('sends one request for callers who look up the same user together', async () => {
  const { directory, requests, requested } = open()
  const lookups = [directory.find('ada'), directory.find('bob'), directory.find('ada')]
  expect(requested()).toEqual(['ada', 'bob'])
  requests[0]?.reply.resolve(ada)
  requests[1]?.reply.reject(new Error('unavailable'))
  expect(await lookups[0]).toBe(ada)
  expect(await lookups[2]).toBe(ada)
  await expect(lookups[1]).rejects.toThrow('unavailable')
})

it('asks again once a lookup has finished', async () => {
  const { directory, requests, requested } = open()
  const failed = directory.find('ada')
  requests[0]?.reply.reject(new Error('unavailable'))
  await expect(failed).rejects.toThrow('unavailable')
  const found = directory.find('ada')
  requests[1]?.reply.resolve(ada)
  expect(await found).toBe(ada)
  expect(requested()).toEqual(['ada', 'ada'])
})

it('keeps the request for the other callers when the first one leaves', async () => {
  const { directory, requests, requested } = open()
  const controller = new AbortController()
  const first = directory.find('ada', { signal: controller.signal })
  const second = directory.find('ada')
  controller.abort('left')
  await expect(first).rejects.toBe('left')
  requests[0]?.reply.resolve(ada)
  expect(await second).toBe(ada)
  expect(requested()).toEqual(['ada'])
})
