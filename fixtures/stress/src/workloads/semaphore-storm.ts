import { createSeededRandom } from '@resiliencejs/schedule/testing'
import type { Permit } from '@resiliencejs/sync'
import { describeValue } from '../describe.ts'
import type { Workload, WorkloadReport } from '../harness.ts'
import { createScopeSource, createSignalSource, type InterruptionSource } from '../interruption.ts'
import { createRetentionProbe } from '../retention.ts'
import {
  createSemaphore,
  nextTurn,
  randomInteger,
  releaseOnce,
  verifySemaphoreUsable,
  verifyState,
  type SemaphoreWorkloadOptions,
} from '../semaphore.ts'
import { shuffledIndexes } from '../shuffle.ts'
import { verifyRetained } from '../verify.ts'

const CAPACITY = 4
/** One waiter in this many is never interrupted, so that the storm unlinks around it. */
const SURVIVOR_SPACING = 100

export function semaphoreStorm({
  size,
  create = createSemaphore,
}: SemaphoreWorkloadOptions): Workload {
  return {
    name: 'semaphore-storm',
    description: 'Interrupt queued waiters in seeded order, then serve those left between them',
    minimum: size,
    seed: 165n,
    async run({ seed, trace }): Promise<WorkloadReport> {
      const semaphore = create(CAPACITY)
      const probe = createRetentionProbe()
      const random = createSeededRandom(seed)
      const sources: InterruptionSource[] = []
      const survivors: Promise<void>[] = []
      let interrupted = 0
      let served = 0
      let failure: Error | undefined

      const queue = (options: Parameters<typeof semaphore.acquire>[0]): Promise<Permit> => {
        const wait = semaphore.acquire({
          ...options,
          weight: randomInteger(random, { min: 1, max: CAPACITY }),
        })
        probe.track(wait)
        return wait
      }
      const serve = (permit: Permit, survivor: number): void => {
        trace.record('serve', { survivor })
        if (survivor !== served) {
          throw new Error(`Survivor ${survivor} was served while survivor ${served} was next`)
        }
        served += 1
        releaseOnce(permit)
      }

      const owner = await semaphore.acquire({ weight: CAPACITY })
      trace.record('queue', { waiters: size })
      for (let index = 0; index < size; index += 1) {
        const source = random.next() < 0.5 ? createSignalSource() : createScopeSource()
        sources.push(source)
        queue(source.waitOptions).then(
          () => {
            failure ??= new Error(`Waiter ${index} was served instead of being interrupted`)
          },
          (reason: unknown) => {
            if (reason === index) interrupted += 1
            else failure ??= new Error(`Waiter ${index} rejected with ${describeValue(reason)}`)
          },
        )
        if (index % SURVIVOR_SPACING !== 0) continue
        const survivor = survivors.length
        const outcome = queue(undefined).then((permit) => serve(permit, survivor))
        // A survivor served during the storm fails before anything awaits it.
        outcome.catch(() => {})
        survivors.push(outcome)
      }
      let pending = size + survivors.length
      const state = { capacity: CAPACITY, inUse: CAPACITY }
      verifyState(semaphore, { ...state, pending })

      try {
        for (const [position, index] of shuffledIndexes(size, random).entries()) {
          const source = sources[index]
          if (source === undefined) throw new Error(`Missing interruption source ${index}`)
          trace.record('interrupt', { position, waiter: index, source: source.kind })
          source.interrupt(index)
          pending -= 1
          verifyState(semaphore, { ...state, pending })
          if (position % 1_024 === 1_023) await nextTurn()
        }
        await nextTurn()
        if (failure !== undefined) throw failure
        if (interrupted !== size) {
          throw new Error(`Expected ${size} interrupted waiters, received ${interrupted}`)
        }
        trace.record('release', { interrupted, survivors: survivors.length })
        releaseOnce(owner)
        await Promise.all(survivors)
        trace.record('quiescent', { interrupted, served })
        const retained = await verifyRetained({ probe, trace })
        const applied = sources.filter((source) => source.applied()).length
        if (applied !== size) {
          throw new Error(`Expected ${size} sources to stay interrupted, received ${applied}`)
        }
        await verifySemaphoreUsable({ semaphore, trace })
        return { operations: interrupted, retained }
      } finally {
        for (const source of sources) source.dispose()
      }
    },
  }
}
