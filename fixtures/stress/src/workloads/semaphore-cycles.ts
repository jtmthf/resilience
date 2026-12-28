import type { Workload, WorkloadReport } from '../harness.ts'
import { createRetentionProbe } from '../retention.ts'
import {
  createSemaphore,
  nextTurn,
  releaseOnce,
  verifySemaphoreUsable,
  verifyState,
  type SemaphoreWorkloadOptions,
} from '../semaphore.ts'
import { verifyRetained } from '../verify.ts'

const CAPACITY = 4
/** A tenth of the permits shows a leak without spending the run on weak references. */
const TRACKING_INTERVAL = 10

export function semaphoreCycles({
  size,
  create = createSemaphore,
}: SemaphoreWorkloadOptions): Workload {
  return {
    name: 'semaphore-cycles',
    description: 'Acquire and release weighted permits in sequence',
    minimum: size,
    seed: 0n,
    async run({ trace }): Promise<WorkloadReport> {
      const semaphore = create(CAPACITY)
      const probe = createRetentionProbe()
      let cycles = 0
      while (cycles < size) {
        const weight = (cycles % CAPACITY) + 1
        trace.record('cycle', { cycle: cycles, weight })
        const permit = await semaphore.acquire({ weight })
        verifyState(semaphore, { capacity: CAPACITY, inUse: weight, pending: 0 })
        if (cycles % TRACKING_INTERVAL === 0) probe.track(permit)
        releaseOnce(permit)
        verifyState(semaphore, { capacity: CAPACITY, inUse: 0, pending: 0 })
        cycles += 1
        if (cycles % 4_096 === 0) await nextTurn()
      }
      const retained = await verifyRetained({ probe, trace })
      await verifySemaphoreUsable({ semaphore, trace })
      return { operations: cycles, retained }
    },
  }
}
