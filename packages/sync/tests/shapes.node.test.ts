/// <reference types="node" />
import { setFlagsFromString } from 'node:v8'
import { runInNewContext } from 'node:vm'
import { expect, it } from 'vitest'
import { ResourcePool, Singleflight, withTaskGroup } from '../src/index.js'

// V8 stores an object literal with getters as a slow dictionary. Whatever the getters captured then
// stays in memory until a full collection, so a busy process keeps promoting finished operations.
// Objects created for each operation must therefore take their getters from a class.
setFlagsFromString('--allow-natives-syntax')
const isFast = runInNewContext('(object) => %HasFastProperties(object)') as (
  object: object,
) => boolean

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
  expect(contexts.slice(1).every(isFast)).toBe(true)
})
