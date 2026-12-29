import { ResourcePool } from '@resiliencejs/sync'
import { expect, it } from 'vitest'
import { executeWorkload } from '../src/harness.ts'
import { poolLifecycle } from '../src/workloads/pool-lifecycle.ts'
import './expose-gc.ts'

it('reuses the same slot across late work, expiry and reconciliation', async () => {
  const result = await executeWorkload(poolLifecycle({ rounds: 100 }), { seed: 180n })
  expect(result.output).toMatch(/^PASS pool-lifecycle seed=180 operations=1100 retained=\d+$/)
})

class LostSlot extends ResourcePool<object> {
  override get size(): number {
    return super.size - this.quarantined
  }
}

it('replays the loss of a quarantined slot', async () => {
  const workload = poolLifecycle({ rounds: 100, create: (options) => new LostSlot(options) })
  const first = await executeWorkload(workload, { seed: 7n })
  expect(first.output).toContain('Expected size=1 during quarantined')
  expect((await executeWorkload(workload, { seed: 7n })).output).toBe(first.output)
})
