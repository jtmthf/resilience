/// <reference types="node" />
import { setFlagsFromString } from 'node:v8'
import { runInNewContext } from 'node:vm'
import { expect, it } from 'vitest'
import { compose, start } from '../src/index.js'

// V8 stores an object literal with getters as a slow dictionary. Whatever the getters captured then
// stays in memory until a full collection, so a busy process keeps promoting finished operations.
// Objects created for each operation must therefore take their getters from a class.
setFlagsFromString('--allow-natives-syntax')
const isFast = runInNewContext('(object) => %HasFastProperties(object)') as (
  object: object,
) => boolean

it.each([
  ['handles', () => start(() => 'value')],
  ['pipelines', () => compose()],
])('creates %s with fast properties', (_name, create) => {
  // The first of a kind can differ from the rest.
  create()
  expect(isFast(create())).toBe(true)
})
