import { KeyedMutex, KeyedSemaphore, type AcquireOptions, type Permit } from '@resiliencejs/sync'
import { describe, expect, it } from 'vitest'
import { executeWorkload } from '../src/harness.ts'
import type { KeyedRunner } from '../src/sequential-keys.ts'
import { nextTurn } from '../src/semaphore.ts'
import { createKeyedMutex, keyedSequence } from '../src/workloads/keyed-sequence.ts'
import { keyedTransitions } from '../src/workloads/keyed-transitions.ts'
import { expectReplayedFailure } from './expect-replayed-failure.ts'
import './expose-gc.ts'
import { RecordingRunner } from './recording-runner.ts'

/** Remembers every key without reporting it. */
class HoardingMutex implements KeyedRunner {
  readonly #mutex = new KeyedMutex<unknown>()
  readonly #keys = new Set<unknown>()

  get size(): number {
    return this.#mutex.size
  }

  run(key: unknown, work: () => Promise<object>): Promise<object> {
    this.#keys.add(key)
    return this.#mutex.runExclusive(key, work)
  }
}

/** Keeps a lock for every key it has seen, as a plain map of mutexes does. */
class KeptMutexes implements KeyedRunner {
  readonly #mutexes = new Map<unknown, KeyedMutex<unknown>>()

  get size(): number {
    return this.#mutexes.size
  }

  run(key: unknown, work: () => Promise<object>): Promise<object> {
    const mutex = this.#mutexes.get(key) ?? new KeyedMutex()
    this.#mutexes.set(key, mutex)
    return mutex.runExclusive(key, work)
  }
}

describe('keyed sequence', () => {
  it('passes when every key is forgotten once it is free', async () => {
    const result = await executeWorkload(keyedSequence({ size: 2_000 }), { seed: 0n })
    expect(result.output).toMatch(/^PASS keyed-sequence seed=0 operations=2000 retained=\d+$/)
  })

  it.each([
    { defect: 'never forgets a key', Defective: KeptMutexes, message: /Expected 64 active keys/ },
    { defect: 'hides the keys it keeps', Defective: HoardingMutex, message: /Retained \d+ track/ },
  ])('reports a mutex that $defect, and replays it', async ({ Defective, message }) => {
    await expectReplayedFailure(
      keyedSequence({ size: 20_000, create: () => new Defective() }),
      message,
    )
  })

  it('reports a mutex that keeps a record of each call, and replays it', async () => {
    await expectReplayedFailure(
      keyedSequence({ size: 20_000, create: () => new RecordingRunner(createKeyedMutex()) }),
      /The heap grew by more than \d+ bytes/,
    )
  })
})

/** Forgets the interruption sources of every tenth caller. */
class DeafSemaphore extends KeyedSemaphore<object> {
  #calls = 0

  override acquire(key: object, options?: AcquireOptions): Promise<Permit> {
    this.#calls += 1
    return super.acquire(key, this.#calls % 10 === 0 ? { weight: options?.weight } : options)
  }
}

/** Delivers every tenth permit late. */
class LateSemaphore extends KeyedSemaphore<object> {
  #calls = 0

  override async acquire(key: object, options?: AcquireOptions): Promise<Permit> {
    this.#calls += 1
    const late = this.#calls % 10 === 0
    const permit = await super.acquire(key, options)
    if (late) await nextTurn()
    return permit
  }
}

/** Runs every callback once more after it finishes. */
class RepeatingSemaphore extends KeyedSemaphore<object> {
  // oxlint-disable-next-line max-params -- overrides the public signature
  override run<T>(key: object, work: () => T, options?: AcquireOptions): Promise<Awaited<T>> {
    const repeat = async (): Promise<Awaited<T>> => {
      await work()
      return await work()
    }
    return super.run(key, repeat, options)
  }
}

/** Frees the capacity of a callback as soon as its caller is interrupted. */
class AbandoningSemaphore extends KeyedSemaphore<object> {
  // oxlint-disable-next-line max-params -- overrides the public signature
  override run<T>(key: object, work: () => T, options?: AcquireOptions): Promise<Awaited<T>> {
    const { promise, reject } = Promise.withResolvers<never>()
    promise.catch(() => {})
    options?.signal?.addEventListener('abort', () => reject(options.signal?.reason))
    const raced = async (): Promise<Awaited<T>> => Promise.race([work(), promise])
    return super.run(key, raced, options)
  }
}

/** Keeps every wait it ever returned. */
class HoardingSemaphore extends KeyedSemaphore<object> {
  readonly #waits: Promise<Permit>[] = []

  override acquire(key: object, options?: AcquireOptions): Promise<Permit> {
    const wait = super.acquire(key, options)
    this.#waits.push(wait)
    return wait
  }
}

/** Leaves the caller of every callback waiting. */
class SilentSemaphore extends KeyedSemaphore<object> {
  // oxlint-disable-next-line max-params -- overrides the public signature
  override run<T>(key: object, work: () => T, options?: AcquireOptions): Promise<Awaited<T>> {
    const { promise, reject } = Promise.withResolvers<Awaited<T>>()
    super.run(key, work, options).catch(reject)
    return promise
  }
}

/** Lets a second release of a permit free a unit that a later owner of the key holds. */
class ForgetfulSemaphore extends KeyedSemaphore<object> {
  readonly #owners = new Map<object, Permit[]>()

  override async acquire(key: object, options?: AcquireOptions): Promise<Permit> {
    const permit = await super.acquire(key, options)
    const owners = this.#owners.get(key) ?? []
    this.#owners.set(key, [...owners, permit])
    let releases = 0
    const release = (): boolean => {
      releases += 1
      if (permit.release()) return true
      // The first repeat comes straight after the release. A later one finds other owners.
      if (releases > 2) for (const owner of this.#owners.get(key) ?? []) owner.release()
      return false
    }
    return new Proxy(permit, {
      get(target, name): unknown {
        return name === 'release' ? release : Reflect.get(target, name, target)
      },
    })
  }
}

/** Uses one entry for every key. */
class SharedSemaphore extends KeyedSemaphore<object> {
  readonly #key = {}

  override acquire(_key: object, options?: AcquireOptions): Promise<Permit> {
    return super.acquire(this.#key, options)
  }
}

describe('keyed transitions', () => {
  it('passes when every key follows its own model', async () => {
    const result = await executeWorkload(keyedTransitions({ size: 5_000 }), { seed: 185n })
    expect(result.output).toMatch(/^PASS keyed-transitions seed=185 operations=5\d+ retained=\d+$/)
  })

  it.each([
    {
      defect: 'keeps an interrupted caller',
      Defective: DeafSemaphore,
      message: /Expected \d+ rejected callers/,
    },
    { defect: 'retains its waits', Defective: HoardingSemaphore, message: /Retained \d+ tracked/ },
    { defect: 'delivers a permit late', Defective: LateSemaphore, message: /was not served while/ },
    {
      defect: 'leaves callers waiting',
      Defective: SilentSemaphore,
      message: /is still waiting for its callback/,
    },
    {
      defect: 'lets a stale release free a replacement',
      Defective: ForgetfulSemaphore,
      message: /Expected \d+ active keys|before its owner released it/,
    },
    { defect: 'repeats a callback', Defective: RepeatingSemaphore, message: /was served twice/ },
    {
      defect: 'abandons an interrupted callback',
      Defective: AbandoningSemaphore,
      message: /did not receive the outcome/,
    },
    {
      defect: 'shares an entry between keys',
      Defective: SharedSemaphore,
      message: /Expected \d+ active keys/,
    },
  ])('reports a semaphore that $defect, and replays it', async ({ Defective, message }) => {
    await expectReplayedFailure(
      keyedTransitions({ size: 5_000, create: (capacity) => new Defective(capacity) }),
      message,
    )
  })
})
