import { createSeededRandom } from '@resiliencejs/schedule/testing'
import type { Permit } from '@resiliencejs/sync'
import type { Workload, WorkloadReport } from '../harness.ts'
import { createRetentionProbe } from '../retention.ts'
import {
  createSemaphore,
  randomInteger,
  releaseOnce,
  verifySemaphoreUsable,
  verifyState,
  type SemaphoreWorkloadOptions,
} from '../semaphore.ts'
import { verifyRetained } from '../verify.ts'

const CAPACITY = 16
const LONGEST_HOLD = 3

export function semaphoreWaiters({
  size,
  create = createSemaphore,
}: SemaphoreWorkloadOptions): Workload {
  return {
    name: 'semaphore-waiters',
    description: 'Queue weighted waiters at once, then serve them all in arrival order',
    minimum: size,
    seed: 165n,
    async run({ seed, trace }): Promise<WorkloadReport> {
      const semaphore = create(CAPACITY)
      const probe = createRetentionProbe()
      const random = createSeededRandom(seed)
      const drained = Promise.withResolvers<void>()
      // A waiter served too early fails before anything awaits the drain.
      drained.promise.catch(() => {})
      let served = 0
      let released = 0
      let inUse = 0

      const serve = async (
        permit: Permit,
        { index, weight }: { readonly index: number; readonly weight: number },
      ): Promise<void> => {
        const hold = randomInteger(random, { min: 0, max: LONGEST_HOLD })
        trace.record('serve', { waiter: index, weight, hold })
        if (index !== served) {
          throw new Error(`Waiter ${index} was served while waiter ${served} was next`)
        }
        served += 1
        inUse += weight
        if (inUse > CAPACITY) throw new Error(`Owners hold ${inUse} of ${CAPACITY} units`)
        for (let turn = 0; turn < hold; turn += 1) await Promise.resolve()
        inUse -= weight
        releaseOnce(permit)
        released += 1
        if (released === size) drained.resolve()
      }

      const owner = await semaphore.acquire({ weight: CAPACITY })
      trace.record('queue', { waiters: size })
      for (let index = 0; index < size; index += 1) {
        const weight = randomInteger(random, { min: 1, max: CAPACITY })
        const wait = semaphore.acquire({ weight })
        probe.track(wait)
        wait.then((permit) => serve(permit, { index, weight })).catch(drained.reject)
      }
      await Promise.resolve()
      verifyState(semaphore, { capacity: CAPACITY, inUse: CAPACITY, pending: size })
      trace.record('release', { waiters: size })
      releaseOnce(owner)
      await drained.promise
      trace.record('quiescent', { served, released })
      const retained = await verifyRetained({ probe, trace })
      await verifySemaphoreUsable({ semaphore, trace })
      return { operations: size, retained }
    },
  }
}
