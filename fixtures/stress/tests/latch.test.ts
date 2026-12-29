import { setFlagsFromString } from 'node:v8'
import { runInNewContext } from 'node:vm'
import { CountdownLatch, type WaitOptions } from '@resiliencejs/sync'
import { expect, it } from 'vitest'
import { executeWorkload } from '../src/harness.ts'
import { latchWaiters } from '../src/workloads/latch-waiters.ts'

// Vitest workers start without --expose-gc, which the retention probe needs.
setFlagsFromString('--expose-gc')
globalThis.gc = runInNewContext('gc') as NonNullable<typeof globalThis.gc>

/** Forgets the interruption sources of every tenth waiter. */
class DeafLatch extends CountdownLatch {
  #calls = 0

  override wait(options?: WaitOptions): Promise<void> {
    this.#calls += 1
    return super.wait(this.#calls % 10 === 0 ? undefined : options)
  }
}

/** Takes an abandoned wait for a report. */
class HastyLatch extends CountdownLatch {
  override wait(options?: WaitOptions): Promise<void> {
    const wait = super.wait(options)
    wait.catch(() => this.countDown())
    return wait
  }
}

/** Keeps every wait it ever returned. */
class HoardingLatch extends CountdownLatch {
  readonly #waits: Promise<void>[] = []

  override wait(options?: WaitOptions): Promise<void> {
    const wait = super.wait(options)
    this.#waits.push(wait)
    return wait
  }
}

it('passes when waits come and go without changing the count', async () => {
  const result = await executeWorkload(latchWaiters({ size: 4_000 }), { seed: 170n })
  expect(result.output).toMatch(/^PASS latch-waiters seed=170 operations=4000 retained=\d+$/)
})

it.each([
  { defect: 'misses an interruption', Defective: DeafLatch, message: /Expected \d+ ended waits/ },
  {
    defect: 'counts an interruption as a report',
    Defective: HastyLatch,
    message: /Expected remaining=\d+/,
  },
  { defect: 'retains its waits', Defective: HoardingLatch, message: /Retained \d+ tracked/ },
])('reports a latch that $defect, and replays it', async ({ Defective, message }) => {
  const workload = latchWaiters({ size: 4_000, create: (count) => new Defective(count) })
  const first = await executeWorkload(workload, { seed: 7n })
  const replay = await executeWorkload(workload, { seed: 7n })
  expect(first.ok).toBe(false)
  expect(first.output).toMatch(message)
  expect(first.output).toContain('Replay: pnpm check:stress latch-waiters --seed 7')
  expect(replay.output).toBe(first.output)
})
