import { setFlagsFromString } from 'node:v8'
import { runInNewContext } from 'node:vm'
import { Barrier, type WaitOptions } from '@resiliencejs/sync'
import { expect, it } from 'vitest'
import { executeWorkload } from '../src/harness.ts'
import { barrierGenerations } from '../src/workloads/barrier-generations.ts'

// Vitest workers start without --expose-gc, which the retention probe needs.
setFlagsFromString('--expose-gc')
globalThis.gc = runInNewContext('gc') as NonNullable<typeof globalThis.gc>

/** Forgets the interruption sources of every tenth participant. */
class DeafBarrier extends Barrier {
  #calls = 0

  override arriveAndWait(options?: WaitOptions): Promise<void> {
    this.#calls += 1
    return super.arriveAndWait(this.#calls % 10 === 0 ? undefined : options)
  }
}

/** Never admits that a round broke. */
class ForgivingBarrier extends Barrier {
  override get broken(): boolean {
    return false
  }
}

it('passes when every round ends for its own participants alone', async () => {
  const result = await executeWorkload(barrierGenerations({ size: 2_000 }), { seed: 169n })
  expect(result.output).toMatch(/^PASS barrier-generations seed=169 operations=2000 retained=\d+$/)
})

it.each([
  { defect: 'misses an interruption', Defective: DeafBarrier },
  { defect: 'hides that it is broken', Defective: ForgivingBarrier },
])('reports a barrier that $defect, and replays it', async ({ Defective }) => {
  const workload = barrierGenerations({
    size: 2_000,
    create: (participants) => new Defective(participants),
  })
  const first = await executeWorkload(workload, { seed: 7n })
  const replay = await executeWorkload(workload, { seed: 7n })
  expect(first.ok).toBe(false)
  expect(first.output).toContain('Expected broken=true after interrupt')
  expect(replay.output).toBe(first.output)
})
