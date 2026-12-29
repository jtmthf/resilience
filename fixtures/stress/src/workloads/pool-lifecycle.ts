import { createSeededRandom } from '@resiliencejs/schedule/testing'
import { ResourcePool, type ResourcePoolOptions } from '@resiliencejs/sync'
import { Duration } from '@resiliencejs/time'
import { createVirtualClock } from '@resiliencejs/time/testing'
import type { Workload, WorkloadReport } from '../harness.ts'
import { createRetentionProbe } from '../retention.ts'
import { nextTurn } from '../semaphore.ts'
import { verifyRetained } from '../verify.ts'

const occupied = ['creating', 'leased', 'idle', 'validating', 'destroying', 'quarantined'] as const
type Slot = (typeof occupied)[number] | 'free'

export function poolLifecycle({
  rounds,
  create = (options): ResourcePool<object> => new ResourcePool(options),
}: {
  readonly rounds: number
  readonly create?: (options: ResourcePoolOptions<object>) => ResourcePool<object>
}): Workload {
  return {
    name: 'pool-lifecycle',
    description: 'Track one slot through interrupted supply, expiry, quarantine and reuse',
    minimum: rounds * 11,
    seed: 180n,
    async run({ seed, trace }): Promise<WorkloadReport> {
      const random = createSeededRandom(seed)
      const time = createVirtualClock()
      const probe = createRetentionProbe()
      let retained = 0
      let creation = Promise.withResolvers<object>()
      let validation = Promise.withResolvers<boolean>()
      let cleanup = Promise.withResolvers<void>()
      let creations = 0
      const checked: object[] = []
      const retired: object[] = []
      const pool = create({
        max: 1,
        time,
        idleTimeout: '1s',
        create() {
          creations++
          return creation.promise
        },
        validate(value) {
          checked.push(value)
          return validation.promise
        },
        destroy(value) {
          retired.push(value)
          return cleanup.promise
        },
      })

      let operations = 0
      function verify(slot: Slot, { pending = 0, capacity = 1 } = {}): void {
        trace.record(slot, { pending, capacity })
        const expected: Record<string, number> = {
          size: Number(slot !== 'free'),
          pending,
          capacity,
          usableCapacity: slot === 'quarantined' ? 0 : capacity,
          ...Object.fromEntries(occupied.map((key) => [key, Number(key === slot)])),
        }
        for (const key of ['size', 'pending', 'capacity', 'usableCapacity', ...occupied] as const) {
          if (pool[key] !== expected[key]) {
            throw new Error(`Expected ${key}=${expected[key]} during ${slot}, got ${pool[key]}`)
          }
        }
        operations++
      }

      for (let round = 0; round < rounds; round++) {
        const shrinkFirst = random.next() < 0.5
        trace.record('round', { round, shrinkFirst })
        creation = Promise.withResolvers<object>()
        validation = Promise.withResolvers<boolean>()
        cleanup = Promise.withResolvers<void>()
        const resource = { round }
        probe.track(resource)

        for (const slot of ['creating', 'validating'] as const) {
          const controller = new AbortController()
          const abandoned = pool.acquire({ signal: controller.signal })
          probe.track(abandoned)
          const outcome = abandoned.catch((reason: unknown) => reason)
          await Promise.resolve()
          controller.abort(round)
          if ((await outcome) !== round) throw new Error('Lost interruption')
          verify(slot)
          const waiting = pool.acquire()
          verify(slot, { pending: 1 })
          if (slot === 'creating') creation.resolve(resource)
          else validation.resolve(true)
          const lease = await waiting
          probe.track(lease)
          if (lease.value !== resource || creations !== round + 1)
            throw new Error('Unexpected supply')
          verify('leased')
          await lease.release()
          verify('idle')
        }
        if (checked.length !== 1 || checked.pop() !== resource) throw new Error('Wrong validation')
        time.advanceBy(Duration.seconds(1))
        verify('destroying')
        if (retired.length !== 1 || retired.pop() !== resource) throw new Error('Wrong expiry')
        if (shrinkFirst) pool.resize(0)
        cleanup.reject(round)
        await nextTurn()
        verify('quarantined', { capacity: shrinkFirst ? 0 : 1 })
        if (!shrinkFirst) pool.resize(0)
        const [failure] = pool.destructionFailures
        if (
          !failure ||
          failure.value !== resource ||
          !pool.reconcile(failure) ||
          pool.reconcile(failure)
        ) {
          throw new Error('Expected exactly one reconciliation')
        }
        probe.track(failure)
        verify('free', { capacity: 0 })
        pool.resize(1)
        if ((round + 1) % 2_000 === 0 || round + 1 === rounds) {
          retained = Math.max(retained, await verifyRetained({ probe, trace }))
        }
      }

      creation = Promise.withResolvers<object>()
      cleanup = Promise.withResolvers<void>()
      const last = pool.acquire()
      creation.resolve({})
      const owner = await last
      const closing = pool.close()
      const releasing = owner.release()
      const closingSize = pool.size
      if (!pool.closed || pool.destroying !== 1 || closingSize !== 1)
        throw new Error('Lost closing slot')
      cleanup.resolve()
      await Promise.all([closing, releasing])
      if (pool.size !== 0 || time.pendingTimerCount !== 0) throw new Error('Incomplete drain')
      return { operations, retained }
    },
  }
}
