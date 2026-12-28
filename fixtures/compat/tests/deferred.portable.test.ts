import * as sync from '@resiliencejs/sync'
import { expect, it } from '@fixture/test-runner'
import { request, type Channel, type Reply } from './deferred-example.ts'

function channelHarness(): {
  readonly channel: Channel
  readonly reply: (outcome: Reply | Error) => void
} {
  let reply: ((outcome: Reply | Error) => void) | undefined
  return {
    channel: {
      send(_message, onReply) {
        reply = onReply
      },
    },
    reply: (outcome) => {
      if (reply === undefined) throw new Error('The channel did not register a reply handler')
      reply(outcome)
    },
  }
}

it('exposes a native promise and first-wins settlement through the public entry point', async () => {
  const deferred = new sync.Deferred<string>()
  expect(deferred.promise).toBeInstanceOf(Promise)
  expect(deferred.resolved).toBe(false)
  expect('then' in deferred).toBe(false)
  expect(deferred.resolve('ready')).toBe(true)
  expect(deferred.resolved).toBe(true)
  expect(deferred.resolve('later')).toBe(false)
  expect(await deferred.promise).toBe('ready')
})

it('commits the first reply and ignores later ones', async () => {
  const { channel, reply } = channelHarness()
  const pending = request(channel, 'ping')
  reply({ text: 'pong' })
  reply({ text: 'later' })
  reply(new Error('late failure'))
  expect(await pending).toBe('pong')
})

it('preserves the original failure when the first reply is an error', async () => {
  const { channel, reply } = channelHarness()
  const pending = request(channel, 'ping')
  const failure = new Error('disconnected')
  reply(failure)
  reply({ text: 'late' })
  const caught = await pending.then(
    () => undefined,
    (error: unknown) => error,
  )
  expect(caught).toBe(failure)
})

it('commits adoption of a pending promise immediately even when it later rejects', async () => {
  const deferred = new sync.Deferred<string>()
  const source = Promise.withResolvers<string>()
  expect(deferred.resolve(source.promise)).toBe(true)
  expect(deferred.resolved).toBe(true)
  expect(deferred.resolve('later')).toBe(false)
  const failure = new Error('source failed')
  source.reject(failure)
  const caught = await deferred.promise.then(
    () => undefined,
    (error: unknown) => error,
  )
  expect(caught).toBe(failure)
})
