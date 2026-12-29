import { expect } from 'vitest'
import { executeWorkload, type Workload } from '../src/harness.ts'
import { nextTurn } from '../src/semaphore.ts'

/** Checks that a workload reports its defect, and the same way when replayed. */
export async function expectReplayedFailure(workload: Workload, message: RegExp): Promise<void> {
  const first = await executeWorkload(workload, { seed: 7n })
  const replay = await executeWorkload(workload, { seed: 7n })
  // An error that nothing observes would end the stress command before it runs the other workloads.
  await nextTurn()
  expect(first.ok).toBe(false)
  expect(first.output).toMatch(message)
  expect(first.output).toContain(`Replay: pnpm check:stress ${workload.name} --seed 7`)
  expect(replay.output).toBe(first.output)
}
