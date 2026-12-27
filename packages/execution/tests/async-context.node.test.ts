/// <reference types="node" />
import { AsyncLocalStorage } from 'node:async_hooks'
import { expect, it } from 'vitest'
import { compose, readOnly, type AttemptContext } from '../src/index.js'
import { defineReaction } from '../src/internal.js'

it('repeats work in the async context of the caller, wherever the work reads its context', async () => {
  const storage = new AsyncLocalStorage<string>()
  const seen: (string | undefined)[] = []
  const work = async (context: AttemptContext) => {
    seen.push(storage.getStore())
    await storage.run('work', async () => {
      await Promise.resolve()
      expect(context.signal.aborted).toBe(false)
    })
    throw new Error('unavailable')
  }
  const twice = defineReaction({ name: 'twice', isPrivate: true, respond: (_, { next }) => next() })
  await storage.run('caller', () =>
    expect(compose(twice).execute(work, { semantics: readOnly() })).rejects.toThrow('unavailable'),
  )
  expect(seen).toEqual(['caller', 'caller'])
})
