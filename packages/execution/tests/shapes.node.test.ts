import { hasFastProperties } from '@fixture/test-runner/fast-properties'
import { expect, it } from 'vitest'
import { compose, start } from '../src/index.js'

it.each([
  ['handles', () => start(() => 'value')],
  ['pipelines', () => compose()],
])('creates %s with fast properties', (_name, create) => {
  // The first of a kind can differ from the rest.
  create()
  expect(hasFastProperties(create())).toBe(true)
})
