import { setFlagsFromString } from 'node:v8'
import { runInNewContext } from 'node:vm'
import { Semaphore, type AcquireOptions, type Permit } from '@resiliencejs/sync'
import { describe, expect, it } from 'vitest'
import { executeWorkload } from '../src/harness.ts'
import { nextTurn, releaseOnce, verifySemaphoreUsable, verifyState } from '../src/semaphore.ts'
import { FailureTrace } from '../src/trace.ts'
import { semaphoreCycles } from '../src/workloads/semaphore-cycles.ts'
import { semaphoreStorm } from '../src/workloads/semaphore-storm.ts'
import { semaphoreTransitions } from '../src/workloads/semaphore-transitions.ts'
import { semaphoreWaiters } from '../src/workloads/semaphore-waiters.ts'

// Vitest workers start without --expose-gc, which the retention probe needs.
setFlagsFromString('--expose-gc')
globalThis.gc = runInNewContext('gc') as NonNullable<typeof globalThis.gc>

/** Loses one unit whenever it issues a heavy permit. */
class LeakySemaphore extends Semaphore {
  override async acquire(options?: AcquireOptions): Promise<Permit> {
    const permit = await super.acquire(options)
    if (options?.weight === 4) this.resize(this.capacity - 1)
    return permit
  }
}

describe('semaphore checks', () => {
  it('reports counts that differ and a permit that was already released', () => {
    const semaphore = new Semaphore(2)
    const permit = semaphore.tryAcquire()
    if (permit === undefined) throw new Error('Expected a permit')
    verifyState(semaphore, { capacity: 2, inUse: 1, pending: 0 })
    expect(() => verifyState(semaphore, { capacity: 2, inUse: 0, pending: 0 })).toThrow(
      'Expected capacity=2 inUse=0 pending=0 available=2, received capacity=2 inUse=1',
    )
    releaseOnce(permit)
    expect(() => releaseOnce(permit)).toThrow('released before its owner')
  })

  it('refuses a semaphore that has not drained', async () => {
    const semaphore = new Semaphore(2)
    const trace = new FailureTrace()
    await verifySemaphoreUsable({ semaphore, trace })
    semaphore.tryAcquire()
    await expect(verifySemaphoreUsable({ semaphore, trace })).rejects.toThrow('inUse=0')
  })
})

describe('semaphore cycles', () => {
  it('passes when every cycle returns its capacity', async () => {
    const result = await executeWorkload(semaphoreCycles({ size: 2_000 }), { seed: 0n })
    expect(result.output).toMatch(/^PASS semaphore-cycles seed=0 operations=2000 retained=\d+$/)
  })

  it('reports the cycle that loses capacity', async () => {
    const workload = semaphoreCycles({
      size: 2_000,
      create: (capacity) => new LeakySemaphore(capacity),
    })
    const result = await executeWorkload(workload, { seed: 0n })
    const replay = await executeWorkload(workload, { seed: 0n })
    expect(result.ok).toBe(false)
    expect(replay.output).toBe(result.output)
    expect(result.output).toContain('Replay: pnpm check:stress semaphore-cycles --seed 0')
    expect(result.output).toContain('#4 cycle')
    expect(result.output).not.toContain('#5 cycle')
  })
})

/** Delivers every tenth permit late, so that the next caller overtakes it. */
class OvertakingSemaphore extends Semaphore {
  #calls = 0

  override async acquire(options?: AcquireOptions): Promise<Permit> {
    this.#calls += 1
    const late = this.#calls % 10 === 0
    const permit = await super.acquire(options)
    if (late) await nextTurn()
    return permit
  }
}

describe('semaphore waiters', () => {
  it('passes when every waiter is served in arrival order', async () => {
    const result = await executeWorkload(semaphoreWaiters({ size: 2_000 }), { seed: 165n })
    expect(result.output).toMatch(/^PASS semaphore-waiters seed=165 operations=2000 retained=\d+$/)
  })

  it('reports the first waiter that was overtaken', async () => {
    const workload = semaphoreWaiters({
      size: 2_000,
      create: (capacity) => new OvertakingSemaphore(capacity),
    })
    const first = await executeWorkload(workload, { seed: 7n })
    const replay = await executeWorkload(workload, { seed: 7n })
    expect(first.ok).toBe(false)
    expect(first.output).toMatch(/Waiter \d+ was served while waiter \d+ was next/)
    expect(replay.output).toBe(first.output)
  })
})

/** Forgets the interruption sources of every tenth caller. */
class DeafSemaphore extends Semaphore {
  #calls = 0

  override acquire(options?: AcquireOptions): Promise<Permit> {
    this.#calls += 1
    return super.acquire(this.#calls % 10 === 0 ? { weight: options?.weight } : options)
  }
}

/** Admits every tenth caller without taking capacity for it. */
class GenerousSemaphore extends Semaphore {
  #calls = 0

  override acquire(options?: AcquireOptions): Promise<Permit> {
    this.#calls += 1
    return this.#calls % 10 === 0 ? new Semaphore(1).acquire() : super.acquire(options)
  }
}

describe('semaphore admission above capacity', () => {
  // An error that nothing observes would end the stress command before it runs the other workloads.
  it('is reported without an unhandled rejection', async () => {
    const workload = semaphoreWaiters({
      size: 2_000,
      create: (capacity) => new GenerousSemaphore(capacity),
    })
    const first = await executeWorkload(workload, { seed: 7n })
    const replay = await executeWorkload(workload, { seed: 7n })
    await nextTurn()
    expect(first.ok).toBe(false)
    expect(first.output).toContain('Expected capacity=16 inUse=16 pending=2000')
    expect(replay.output).toBe(first.output)
  })
})

describe('semaphore storm', () => {
  it('passes when interrupted waiters leave and the others are served', async () => {
    const result = await executeWorkload(semaphoreStorm({ size: 2_000 }), { seed: 165n })
    expect(result.output).toMatch(/^PASS semaphore-storm seed=165 operations=2000 retained=\d+$/)
  })

  it('reports the first interruption that leaves its waiter queued', async () => {
    const workload = semaphoreStorm({
      size: 2_000,
      create: (capacity) => new DeafSemaphore(capacity),
    })
    const first = await executeWorkload(workload, { seed: 7n })
    const replay = await executeWorkload(workload, { seed: 7n })
    expect(first.ok).toBe(false)
    expect(first.output).toMatch(/Expected capacity=4 inUse=4 pending=\d+ available=0, received/)
    expect(replay.output).toBe(first.output)
  })

  it('reports a survivor that was served during the storm', async () => {
    const workload = semaphoreStorm({
      size: 2_000,
      create: (capacity) => new GenerousSemaphore(capacity),
    })
    const result = await executeWorkload(workload, { seed: 7n })
    const replay = await executeWorkload(workload, { seed: 7n })
    expect(result.ok).toBe(false)
    expect(replay.output).toBe(result.output)
    expect(result.output).toContain('FAIL semaphore-storm seed=7')
  })
})

/** Never applies a reduction in capacity that owners already exceed. */
class StubbornSemaphore extends Semaphore {
  override resize(capacity: number): void {
    if (capacity >= this.inUse) super.resize(capacity)
  }
}

describe('semaphore transitions', () => {
  it('passes when the semaphore follows the model', async () => {
    const result = await executeWorkload(semaphoreTransitions({ size: 20_000 }), { seed: 165n })
    expect(result.output).toMatch(
      /^PASS semaphore-transitions seed=165 operations=20000 retained=\d+$/,
    )
  })

  it.each([
    {
      defect: 'ignores a reduced capacity',
      Defective: StubbornSemaphore,
      message: /Expected capacity=/,
    },
    {
      defect: 'keeps an interrupted caller',
      Defective: DeafSemaphore,
      message: /Expected capacity=/,
    },
    {
      defect: 'serves callers out of order',
      Defective: OvertakingSemaphore,
      message: /was served after caller/,
    },
    {
      defect: 'admits a caller over capacity',
      Defective: GenerousSemaphore,
      message: /Expected capacity=/,
    },
  ])('reports a semaphore that $defect, and replays it', async ({ Defective, message }) => {
    const workload = semaphoreTransitions({
      size: 20_000,
      create: (capacity) => new Defective(capacity),
    })
    const first = await executeWorkload(workload, { seed: 7n })
    const replay = await executeWorkload(workload, { seed: 7n })
    expect(first.ok).toBe(false)
    expect(first.output).toMatch(message)
    expect(replay.output).toBe(first.output)
  })
})
