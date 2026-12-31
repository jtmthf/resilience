import { Queue, QueueFullError } from '@resiliencejs/admission'
import { expect, it } from '@fixture/test-runner'
import { CacheWarmer } from './overflow-example.ts'

it('replaces as many optional entries as an urgent one needs', async () => {
  const skipped: string[] = []
  const warmer = new CacheWarmer(10, ({ key }) => skipped.push(key))
  const optional = (key: string, cost: number) => warmer.plan({ key, cost, urgent: false })
  const urgent = (key: string, cost: number) => warmer.plan({ key, cost, urgent: true })
  expect([optional('a', 2), urgent('b', 3), optional('c', 2), optional('d', 3)]).toEqual([
    true,
    true,
    true,
    true,
  ])
  // The plan takes the optional entry only to skip it, but leaves the urgent one to its caller.
  expect(optional('e', 1)).toBe(true)
  expect(skipped).toEqual(['e'])
  expect(urgent('too much', 8)).toBe(false)
  expect(skipped).toEqual(['e'])
  expect(urgent('f', 4)).toBe(true)
  expect(skipped).toEqual(['e', 'a', 'c'])

  const loaded: string[] = []
  await warmer.load((key) => {
    loaded.push(key)
    return Promise.resolve()
  })
  expect(loaded).toEqual(['b', 'd', 'f'])
})

it('refuses, discards or evicts with the built-in strategies', async () => {
  const discarded: string[] = []
  const queueWith = (overflow: 'reject' | 'discard-incoming' | 'evict-oldest' | 'evict-lowest') => {
    const queue = new Queue<string>({
      capacity: { count: 1 },
      order: { priority: (value) => (value === 'new' ? 1 : 0) },
      overflow,
      onDiscard: (value, reason) => discarded.push(`${value} ${reason}`),
    })
    queue.tryEnqueue(`old for ${overflow}`)
    return queue
  }
  await expect(queueWith('reject').enqueue('new')).rejects.toBeInstanceOf(QueueFullError)
  expect(await queueWith('discard-incoming').enqueue('new')).toEqual({ kind: 'discarded' })
  expect(await queueWith('evict-oldest').enqueue('new')).toEqual({ kind: 'accepted' })
  expect(await queueWith('evict-lowest').enqueue('new')).toEqual({ kind: 'accepted' })
  expect(discarded).toEqual([
    'new overflow',
    'old for evict-oldest overflow',
    'old for evict-lowest overflow',
  ])
})
