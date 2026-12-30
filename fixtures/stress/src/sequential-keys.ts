import type { Workload, WorkloadReport } from './harness.ts'
import { createHeapGrowthCheck, createRetentionProbe } from './retention.ts'
import { nextTurn } from './semaphore.ts'
import { verifyRetained } from './verify.ts'

/** Independent keys that stay in use while the others come and go. */
const OUTSTANDING = 64
const SEGMENTS = 10
/** One hot key is used again, by two callers at once, after this many others. */
const HOT_INTERVAL = 8
/** Shows a leak without spending the run on weak references. Odd, to reach every kind of key. */
const TRACKING_INTERVAL = 11
/** One callback in this many fails, which must free its key too. Odd for the same reason. */
const FAILURE_INTERVAL = 101

/** What keyed locks and shared flights have in common. */
export interface KeyedRunner {
  readonly size: number
  readonly run: (key: unknown, work: () => Promise<object>) => Promise<object>
}

export interface SequentialKeysOptions {
  /** How many different keys to use, which is also the least that the workload accepts. */
  readonly size: number
  /** Lets a test supply a primitive with a known defect. */
  readonly create?: () => KeyedRunner
}

/** Half of the keys are object references, which only the caller and the primitive can hold. */
function keyOf(id: number): unknown {
  if (id % 2 === 0) return { key: id }
  return id % 4 === 1 ? `key-${id}` : id
}

export function sequentialKeys({
  name,
  description,
  size,
  create,
  hotCalls,
}: Pick<Workload, 'name' | 'description'> &
  Required<SequentialKeysOptions> & {
    /** How often two simultaneous callers of one key run their work: once if they share it. */
    readonly hotCalls: 1 | 2
  }): Workload {
  return {
    name,
    description,
    minimum: size,
    seed: 0n,
    async run({ trace }): Promise<WorkloadReport> {
      const runner = create()
      const verifySize = (expected: number): void => {
        if (runner.size !== expected) {
          throw new Error(`Expected ${expected} active keys, received ${runner.size}`)
        }
      }

      const gate = Promise.withResolvers<object>()
      const outstanding = createRetentionProbe()
      const held = Array.from({ length: OUTSTANDING }, (_, index) => {
        const key = { outstanding: index }
        outstanding.track(key)
        return runner.run(key, () => gate.promise)
      })
      verifySize(OUTSTANDING)

      const hot = { key: 'hot' }
      const useHotKey = async (): Promise<void> => {
        let calls = 0
        const work = (): Promise<object> => {
          calls += 1
          return Promise.resolve(hot)
        }
        const uses = [runner.run(hot, work), runner.run(hot, work)]
        verifySize(OUTSTANDING + 1)
        await Promise.all(uses)
        if (calls !== hotCalls) {
          throw new Error(`Expected ${hotCalls} calls for the hot key, received ${calls}`)
        }
        verifySize(OUTSTANDING)
      }

      const checkHeapGrowth = createHeapGrowthCheck()
      const segmentSize = Math.ceil(size / SEGMENTS)
      let keys = 0
      let retained = 0
      for (let segment = 1; segment <= SEGMENTS; segment += 1) {
        // A new probe each time keeps its references out of the heap growth.
        const probe = createRetentionProbe()
        for (const end = segment * segmentSize; keys < end; keys += 1) {
          const id = keys
          const fails = id % FAILURE_INTERVAL === FAILURE_INTERVAL - 1
          trace.record('key', { id, fails })
          const key = keyOf(id)
          const outcome = { id }
          let calls = 0
          const use = runner.run(key, () => {
            calls += 1
            return fails ? Promise.reject(outcome) : Promise.resolve(outcome)
          })
          if (id % TRACKING_INTERVAL === 0) {
            if (typeof key === 'object' && key !== null) probe.track(key)
            probe.track(outcome)
            probe.track(use)
          }
          const received: unknown = await use.then(
            (value) => (fails ? undefined : value),
            (reason: unknown) => (fails ? reason : undefined),
          )
          if (received !== outcome) throw new Error(`Key ${id} lost its outcome`)
          if (calls !== 1) throw new Error(`Expected 1 call for key ${id}, received ${calls}`)
          verifySize(OUTSTANDING)
          if (id % HOT_INTERVAL === 0) await useHotKey()
          if (id % 4_096 === 0) await nextTurn()
        }
        retained = Math.max(retained, await verifyRetained({ probe, trace }))
        await checkHeapGrowth()
      }

      gate.resolve(hot)
      await Promise.all(held.splice(0))
      verifySize(0)
      trace.record('quiescent', { keys })
      retained = Math.max(retained, await verifyRetained({ probe: outstanding, trace }))
      await runner.run(hot, () => Promise.resolve(hot))
      verifySize(0)
      return { operations: keys, retained }
    },
  }
}
