import { hasFastProperties } from '@fixture/test-runner/fast-properties'
import { expect, it } from 'vitest'
import { ResourcePool, Singleflight, withTaskGroup } from '../src/index.js'

it.each<[string, (receive: (context: object) => void) => Promise<unknown>]>([
  ['task group', (receive) => withTaskGroup((group) => group.spawn(receive))],
  ['flight', (receive) => new Singleflight<string, void>().run('key', receive)],
  ['resource creation', (receive) => new ResourcePool({ max: 1, create: receive }).acquire()],
])('creates %s contexts with fast properties', async (_name, run) => {
  const contexts: object[] = []
  const receive = (context: object): void => {
    contexts.push(context)
  }
  await run(receive)
  await run(receive)
  // The first of a kind can differ from the rest.
  expect(contexts).toHaveLength(2)
  expect(contexts.slice(1).every(hasFastProperties)).toBe(true)
})
