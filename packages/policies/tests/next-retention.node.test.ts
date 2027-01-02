/// <reference types="node" />
import { getEventListeners } from 'node:events'
import { setFlagsFromString } from 'node:v8'
import { runInNewContext } from 'node:vm'
import {
  custom,
  policy,
  retry,
  timeout,
  TimeoutError,
  type Policy,
} from '@resiliencejs/policies/next'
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
  ['a retry of a timeout', policy(retry({ retries: 1, delay: '1ms' }), timeout('1ms'))],
  ['a timeout around a retry', policy(timeout('1ms'), retry())],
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

it('lets a signal that lives on forget calls whose later try had copies', async () => {
  const controller = new AbortController()
  const copying = custom((next) => Promise.race([next(), next()]))
  const list = policy(retry({ delay: '0s' }), timeout('5ms'), copying)
  const inputs: WeakRef<object>[] = []
  const call = async () => {
    const input = {}
    inputs.push(new WeakRef(input))
    const slow = Promise.withResolvers<object>()
    let calls = 0
    const work = () => {
      calls += 1
      return calls === 3 ? Promise.resolve(input) : slow.promise
    }
    await list.run(work, { signal: controller.signal })
    await turn()
    slow.resolve({})
  }
  await Promise.all(Array.from({ length: 20 }, call))
  await turn()
  collect()
  await turn()
  expect(inputs.filter((input) => input.deref() !== undefined).length).toBeLessThanOrEqual(2)
  // Still in use, so that only the calls could be forgotten.
  controller.abort()
})

it.each<[string, Policy]>([
  ['an empty list', policy()],
  ['a timeout', timeout('1s')],
  ['a step', passOn],
  ['a retry', retry({ retries: 1, delay: '0s' })],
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

it.each<[string, { list: Policy; hangs?: boolean }]>([
  ['alone', { list: retry({ retries: Infinity, delay: '0s' }) }],
  [
    'while the first one hangs',
    {
      list: policy(retry({ retries: Infinity, delay: '0s' }), timeout('1m'), timeout('1ms')),
      hangs: true,
    },
  ],
  [
    'around other pieces',
    {
      list: policy(
        timeout('1m'),
        passOn,
        retry({ retries: Infinity, delay: '0s' }),
        passOn,
        timeout('1m'),
      ),
    },
  ],
])('keeps none of the failed tries of endless retries %s', async (_, { list, hangs = false }) => {
  const controller = new AbortController()
  const errors: WeakRef<Error>[] = []
  let heapAfterWarmUp = 0
  let growth = 0
  let isFirst = true
  const result = list.run(
    () => {
      if (hangs && isFirst) {
        isFirst = false
        return new Promise(() => {})
      }
      const error = new Error('down')
      if (errors.length < 1_000) errors.push(new WeakRef(error))
      throw error
    },
    { signal: controller.signal },
  )
  const left = result.catch((error: unknown) => error)
  while (errors.length < 1_000) await turn()
  for (let round = 0; round < 10; round += 1) await turn()
  collect()
  heapAfterWarmUp = process.memoryUsage().heapUsed
  for (let round = 0; round < 40; round += 1) await turn()
  collect()
  growth = process.memoryUsage().heapUsed - heapAfterWarmUp
  const kept = errors.filter((error) => error.deref() !== undefined).length
  const listeners = getEventListeners(controller.signal, 'abort').length
  controller.abort('left')
  expect(await left).toBe('left')
  expect(kept).toBeLessThanOrEqual(2)
  expect(growth).toBeLessThan(500_000)
  expect(listeners).toBeLessThanOrEqual(1)
})
