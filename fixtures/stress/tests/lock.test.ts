import { setFlagsFromString } from 'node:v8'
import { runInNewContext } from 'node:vm'
import { Mutex, ReadWriteLock, type Permit, type WaitOptions } from '@resiliencejs/sync'
import { describe, expect, it } from 'vitest'
import { executeWorkload, type Workload } from '../src/harness.ts'
import { nextTurn } from '../src/semaphore.ts'
import { mutexContention, readWriteContention } from '../src/workloads/lock-contention.ts'

// Vitest workers start without --expose-gc, which the retention probe needs.
setFlagsFromString('--expose-gc')
globalThis.gc = runInNewContext('gc') as NonNullable<typeof globalThis.gc>

async function expectReplayedFailure(workload: Workload, message: RegExp): Promise<void> {
  const first = await executeWorkload(workload, { seed: 7n })
  const replay = await executeWorkload(workload, { seed: 7n })
  // An error that nothing observes would end the stress command before it runs the other workloads.
  await nextTurn()
  expect(first.ok).toBe(false)
  expect(first.output).toMatch(message)
  expect(first.output).toContain(`Replay: pnpm check:stress ${workload.name} --seed 7`)
  expect(replay.output).toBe(first.output)
}

/** Forgets the interruption sources of every tenth caller. */
class DeafMutex extends Mutex {
  #calls = 0

  override acquire(options?: WaitOptions): Promise<Permit> {
    this.#calls += 1
    return super.acquire(this.#calls % 10 === 0 ? undefined : options)
  }
}

/** Admits every tenth caller without waiting for the owner. */
class GenerousMutex extends Mutex {
  #calls = 0

  override acquire(options?: WaitOptions): Promise<Permit> {
    this.#calls += 1
    return this.#calls % 10 === 0 ? new Mutex().acquire() : super.acquire(options)
  }
}

/** Keeps every wait it ever returned. */
class HoardingMutex extends Mutex {
  readonly #waits: Promise<Permit>[] = []

  override acquire(options?: WaitOptions): Promise<Permit> {
    const wait = super.acquire(options)
    this.#waits.push(wait)
    return wait
  }
}

/** Lets every tenth reader join without regard for writers. */
class ReaderFirstLock extends ReadWriteLock {
  #calls = 0

  override acquireRead(options?: WaitOptions): Promise<Permit> {
    this.#calls += 1
    return this.#calls % 10 === 0 ? new ReadWriteLock().acquireRead() : super.acquireRead(options)
  }
}

/** Never lets readers overlap. */
class SerialLock extends ReadWriteLock {
  override acquireRead(options?: WaitOptions): Promise<Permit> {
    return super.acquireWrite(options)
  }
}

/** Lets a caller pass those that are waiting. */
class BargingLock extends ReadWriteLock {
  override tryAcquireRead(): Permit | undefined {
    return new ReadWriteLock().tryAcquireRead()
  }
}

describe('mutex contention', () => {
  it('passes when every update is exclusive and served in arrival order', async () => {
    const result = await executeWorkload(mutexContention({ size: 2_000 }), { seed: 170n })
    expect(result.output).toMatch(/^PASS mutex-contention seed=170 operations=2000 retained=\d+$/)
  })

  it.each([
    { defect: 'keeps an interrupted caller', Defective: DeafMutex, message: /while interrupted/ },
    { defect: 'admits two owners', Defective: GenerousMutex, message: /while waiting/ },
    { defect: 'retains its waits', Defective: HoardingMutex, message: /Retained \d+ tracked/ },
  ])('reports a mutex that $defect, and replays it', async ({ Defective, message }) => {
    await expectReplayedFailure(
      mutexContention({ size: 2_000, create: () => new Defective() }),
      message,
    )
  })
})

describe('read-write contention', () => {
  it('passes when readers and writers both proceed', async () => {
    const result = await executeWorkload(readWriteContention({ size: 2_000 }), { seed: 170n })
    expect(result.output).toMatch(
      /^PASS read-write-contention seed=170 operations=2000 retained=\d+$/,
    )
  })

  it.each([
    { defect: 'lets readers pass a writer', Defective: ReaderFirstLock, message: /while waiting/ },
    {
      defect: 'serves one reader at a time',
      Defective: SerialLock,
      message: /Expected \d+ owners/,
    },
    { defect: 'refuses nobody at once', Defective: BargingLock, message: /passed \d+ waiting/ },
  ])('reports a lock that $defect, and replays it', async ({ Defective, message }) => {
    await expectReplayedFailure(
      readWriteContention({ size: 2_000, create: () => new Defective() }),
      message,
    )
  })
})
