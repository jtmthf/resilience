/// <reference types="node" />
import { getEventListeners } from 'node:events'
import { setFlagsFromString } from 'node:v8'
import { runInNewContext } from 'node:vm'
import { custom, policy, timeout, TimeoutError, type Policy } from '@resiliencejs/policies/next'
import { expect, it } from 'vitest'

setFlagsFromString('--expose-gc')
const collect = runInNewContext('gc') as () => void
const turn = () =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, 5)
  })
const passOn = custom((next) => next())

it.each<[string, Policy]>([
  ['a timeout', timeout('1ms')],
  ['a step around a timeout', policy(passOn, timeout('1ms'))],
  ['a timeout around a step', policy(timeout('1ms'), passOn)],
  ['a longer timeout', policy(timeout('1m'), passOn, timeout('1ms'))],
])('forgets work that never stops after %s', async (_, list) => {
  const { signal } = new AbortController()
  const inputs: WeakRef<object>[] = []
  const hang = async () => {
    const input = {}
    inputs.push(new WeakRef(input))
    const work = () =>
      new Promise<never>(() => {
        Object.freeze(input)
      })
    // Vitest would keep a promise that it was given.
    return TimeoutError.is(await list.run(work, { signal }).catch((error: unknown) => error))
  }
  const timedOut = await Promise.all(Array.from({ length: 50 }, hang))
  expect(timedOut.every(Boolean)).toBe(true)
  await turn()
  collect()
  await turn()
  // The host can keep the latest one.
  expect(inputs.filter((input) => input.deref() !== undefined).length).toBeLessThanOrEqual(2)
  expect(getEventListeners(signal, 'abort')).toEqual([])
})

it.each<[string, Policy]>([
  ['an empty list', policy()],
  ['a timeout', timeout('1s')],
  ['a step', passOn],
])('lets the host report a failure that nobody handles through %s', async (_, list) => {
  const error = new Error('forgotten')
  const reported: unknown[] = []
  const existing = process.listeners('unhandledRejection')
  process.removeAllListeners('unhandledRejection')
  process.on('unhandledRejection', (reason) => reported.push(reason))
  try {
    void list.run(() => Promise.reject(error))
    await turn()
  } finally {
    process.removeAllListeners('unhandledRejection')
    for (const listener of existing) process.on('unhandledRejection', listener)
  }
  expect(reported).toEqual([error])
})
