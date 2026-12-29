import { Barrier, BrokenBarrierError } from '@resiliencejs/sync'
import { expect, it } from '@fixture/test-runner'
import { migrate, type Phase } from './barrier-example.ts'

it('finishes each phase on every shard before any starts the next', async () => {
  const log: string[] = []
  const phase =
    (name: string): Phase =>
    async (shard) => {
      // The second shard is slower.
      if (shard === 'b')
        await new Promise((resolve) => {
          setTimeout(resolve, 5)
        })
      log.push(`${name} ${shard}`)
    }
  await migrate({ shards: ['a', 'b'], phases: [phase('copy'), phase('verify'), phase('switch')] })
  expect(log).toEqual(['copy a', 'copy b', 'verify a', 'verify b', 'switch a', 'switch b'])
})

it('stops every shard when one fails or the caller gives up', async () => {
  const switched: string[] = []
  const switchOver: Phase = async (shard) => void switched.push(shard)
  const failure = new Error('disk full')
  const copy: Phase = async (shard) => {
    if (shard === 'b') throw failure
  }
  await expect(migrate({ shards: ['a', 'b'], phases: [copy, switchOver] })).rejects.toBe(failure)

  const controller = new AbortController()
  const interrupted: Phase = async (shard) => {
    if (shard === 'b') controller.abort('gave up')
  }
  const { signal } = controller
  await expect(
    migrate({ shards: ['a', 'b'], phases: [interrupted, switchOver] }, { signal }),
  ).rejects.toBe('gave up')
  expect(switched).toEqual([])
})

it('refuses arrivals from the interruption of one participant until a reset', async () => {
  const barrier = new Barrier(2)
  const controller = new AbortController()
  const interrupted = barrier.arriveAndWait({ signal: controller.signal })
  controller.abort('left')
  await expect(interrupted).rejects.toBe('left')
  expect(barrier.broken).toBe(true)
  const refusal: unknown = await barrier.arriveAndWait().catch((error: unknown) => error)
  expect(BrokenBarrierError.is(refusal) && refusal.cause).toBe('left')
  barrier.reset()
  await Promise.all([barrier.arriveAndWait(), barrier.arriveAndWait()])
})
