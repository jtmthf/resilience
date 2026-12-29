import { Barrier, type WaitOptions } from '@resiliencejs/sync'

export type Phase = (shard: string) => Promise<void>

export interface Migration {
  readonly shards: readonly string[]
  readonly phases: readonly Phase[]
}

/** Takes every shard through the same phases. No shard starts a phase until all have finished the last. */
export async function migrate({ shards, phases }: Migration, options?: WaitOptions): Promise<void> {
  if (shards.length === 0) return
  const barrier = new Barrier(shards.length)
  await Promise.all(
    shards.map(async (shard) => {
      try {
        for (const phase of phases) {
          await phase(shard)
          await barrier.arriveAndWait(options)
        }
      } catch (error) {
        // This shard will never arrive again, so reject the others instead of leaving them waiting.
        barrier.close()
        throw error
      }
    }),
  )
}
