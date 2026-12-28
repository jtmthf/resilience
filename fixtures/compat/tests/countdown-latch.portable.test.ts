import { ClosedError } from '@resiliencejs/sync'
import { expect, it } from '@fixture/test-runner'
import { Startup } from './countdown-latch-example.ts'

const send = () => Promise.resolve('sent')

/** Components that start when told to. */
function components() {
  const database = Promise.withResolvers<void>()
  const cache = Promise.withResolvers<void>()
  const startup = new Startup([{ start: () => database.promise }, { start: () => cache.promise }])
  return { startup, database, cache }
}

it('holds requests until every component has started, even if one caller gives up', async () => {
  const { startup, database, cache } = components()
  const controller = new AbortController()
  const held = startup.request(send)
  const abandoned = startup.request(send, { signal: controller.signal })
  database.resolve()
  await database.promise
  expect(startup.remaining).toBe(1)
  controller.abort('left the page')
  await expect(abandoned).rejects.toBe('left the page')
  expect(startup.remaining).toBe(1)
  cache.resolve()
  expect(await held).toBe('sent')
  expect(await startup.request(send)).toBe('sent')
})

it('rejects requests once a component fails to start', async () => {
  const { startup, database, cache } = components()
  const held = startup.request(send)
  database.reject(new Error('refused'))
  await expect(held).rejects.toBeInstanceOf(ClosedError)
  cache.resolve()
  await expect(startup.request(send)).rejects.toBeInstanceOf(ClosedError)
})

it('sends at once when there is nothing to start', async () => {
  expect(await new Startup([]).request(send)).toBe('sent')
})
