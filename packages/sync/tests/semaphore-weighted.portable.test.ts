import { describe, expect, it } from '@fixture/test-runner'
import { createCancellationScope, DeadlineExceededError } from '@resiliencejs/cancellation'
import { Deadline } from '@resiliencejs/time'
import { ClosedError, Semaphore, type Permit } from '../src/index.js'
import { interruption } from './interruption-source.js'
import { lateClock, second } from './late-clock.js'

/** Takes capacity that must be free. */
function take(semaphore: Semaphore, weight: number): Permit {
  const permit = semaphore.tryAcquire({ weight })
  if (!permit) throw new Error(`Expected ${weight} free units`)
  return permit
}

describe('weighted acquisition', () => {
  it('takes and returns the whole weight with one permit', async () => {
    const semaphore = new Semaphore(5)
    const permit = await semaphore.acquire({ weight: 3 })
    expect(semaphore.inUse).toBe(3)
    expect(semaphore.available).toBe(2)
    expect(semaphore.tryAcquire({ weight: 3 })).toBeUndefined()
    expect(semaphore.inUse).toBe(3)
    const other = take(semaphore, 2)
    expect(semaphore.available).toBe(0)
    expect(permit.release()).toBe(true)
    expect(permit.release()).toBe(false)
    expect(semaphore.available).toBe(3)
    other.release()
    expect(await semaphore.run(() => semaphore.inUse, { weight: 5 })).toBe(5)
    expect(semaphore.available).toBe(5)
  })

  it('keeps lighter callers behind a head that does not fit', async () => {
    const semaphore = new Semaphore(3)
    const owners = [take(semaphore, 1), take(semaphore, 1)]
    const started: string[] = []
    const heavy = semaphore.run(() => started.push('heavy'), { weight: 3 })
    const light = semaphore.run(() => started.push('light'))
    expect(semaphore.available).toBe(1)
    expect(semaphore.tryAcquire()).toBeUndefined()
    owners[0]?.release()
    expect(semaphore.available).toBe(2)
    expect(semaphore.tryAcquire()).toBeUndefined()
    owners[1]?.release()
    expect(semaphore.inUse).toBe(3)
    await Promise.all([heavy, light])
    expect(started).toEqual(['heavy', 'light'])
    expect(semaphore.available).toBe(3)
  })

  it('reserves capacity for every caller that fits after one release', async () => {
    const semaphore = new Semaphore(4)
    const owner = take(semaphore, 4)
    const waits = [1, 2, 2].map((weight) => semaphore.acquire({ weight }))
    owner.release()
    expect(semaphore.inUse).toBe(3)
    expect(semaphore.tryAcquire()).toBeUndefined()
    const [first, next] = await Promise.all(waits.slice(0, 2))
    expect(semaphore.inUse).toBe(3)
    first?.release()
    expect(semaphore.inUse).toBe(4)
    next?.release()
    ;(await waits[2])?.release()
    expect(semaphore.inUse).toBe(0)
  })
})

describe('capacity limits', () => {
  it('defaults the maximum to the initial capacity and requires one when starting at zero', () => {
    const fixed = new Semaphore(3)
    expect(() => fixed.resize(4)).toThrow(RangeError)
    expect(() => new Semaphore(0)).toThrow(RangeError)
    expect(() => new Semaphore(0, {})).toThrow(RangeError)
    const paused = new Semaphore(0, { maxCapacity: 2 })
    expect(paused.capacity).toBe(0)
    expect(paused.available).toBe(0)
    expect(paused.tryAcquire()).toBeUndefined()
  })

  it('rejects invalid capacities and maximums', () => {
    const semaphore = new Semaphore(2, { maxCapacity: 4 })
    for (const capacity of [-1, 1.5, NaN, Infinity, 5, Number.MAX_SAFE_INTEGER + 1]) {
      expect(() => new Semaphore(capacity, { maxCapacity: 4 })).toThrow(RangeError)
      expect(() => semaphore.resize(capacity)).toThrow(RangeError)
    }
    for (const maxCapacity of [-1, 0, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
      expect(() => new Semaphore(0, { maxCapacity })).toThrow(RangeError)
    }
    const text = '1' as unknown as number
    expect(() => new Semaphore(1, { maxCapacity: text })).toThrow(TypeError)
    expect(() => semaphore.resize(text)).toThrow(TypeError)
    expect(semaphore.capacity).toBe(2)
  })

  it('rejects weights that could never fit, even while interrupted or closed', async () => {
    const semaphore = new Semaphore(1, { maxCapacity: 3 })
    const signal = AbortSignal.abort('stopped')
    let started = false
    const work = () => {
      started = true
    }
    const check = async (weight: number, error: typeof RangeError | typeof TypeError) => {
      expect(() => semaphore.tryAcquire({ weight })).toThrow(error)
      await expect(semaphore.acquire({ weight, signal })).rejects.toBeInstanceOf(error)
      await expect(semaphore.run(work, { weight, signal })).rejects.toBeInstanceOf(error)
    }
    const checkAll = async () => {
      for (const weight of [-1, 0, 1.5, NaN, Infinity, 4]) await check(weight, RangeError)
      await check('1' as unknown as number, TypeError)
    }
    await checkAll()
    expect(semaphore.pending).toBe(0)
    expect(semaphore.inUse).toBe(0)
    semaphore.close()
    await checkAll()
    expect(started).toBe(false)
  })

  it('reads the weight once, so that a caller cannot queue with another one', () => {
    const semaphore = new Semaphore(2)
    const owner = take(semaphore, 1)
    let reads = 0
    const wait = semaphore.acquire({
      get weight() {
        reads++
        return reads === 1 ? 2 : 1
      },
    })
    expect(reads).toBe(1)
    owner.release()
    expect(semaphore.inUse).toBe(2)
    return wait
  })

  it('stays exact at the largest safe capacity', () => {
    const semaphore = new Semaphore(Number.MAX_SAFE_INTEGER)
    const permit = take(semaphore, Number.MAX_SAFE_INTEGER)
    expect(semaphore.tryAcquire({ weight: Number.MAX_SAFE_INTEGER })).toBeUndefined()
    permit.release()
    expect(semaphore.available).toBe(Number.MAX_SAFE_INTEGER)
  })
})

describe('resizing', () => {
  it('admits every waiting caller that fits as soon as capacity grows', async () => {
    const semaphore = new Semaphore(0, { maxCapacity: 4 })
    const started: number[] = []
    const waits = [2, 2, 1].map((weight) => semaphore.run(() => started.push(weight), { weight }))
    expect(semaphore.pending).toBe(3)
    semaphore.resize(1)
    // Only the last caller would fit, and it cannot pass the others.
    expect(semaphore.inUse).toBe(0)
    expect(semaphore.available).toBe(1)
    semaphore.resize(4)
    expect(semaphore.inUse).toBe(4)
    expect(semaphore.pending).toBe(3)
    await Promise.all(waits)
    expect(started).toEqual([2, 2, 1])
    expect(semaphore.pending).toBe(0)
    expect(semaphore.available).toBe(4)
  })

  it('keeps owners and reservations when capacity shrinks', async () => {
    const semaphore = new Semaphore(4)
    const owner = take(semaphore, 2)
    const other = take(semaphore, 2)
    const reserved = semaphore.acquire({ weight: 2 })
    const waiting = semaphore.acquire()
    other.release()
    semaphore.resize(1)
    expect(semaphore.capacity).toBe(1)
    expect(semaphore.inUse).toBe(4)
    expect(semaphore.available).toBe(0)
    expect(semaphore.pending).toBe(2)
    const permit = await reserved
    expect(semaphore.pending).toBe(1)
    expect(owner.release()).toBe(true)
    expect(semaphore.inUse).toBe(2)
    expect(semaphore.available).toBe(0)
    permit.release()
    // The light caller now fits in the smaller capacity.
    expect(semaphore.inUse).toBe(1)
    ;(await waiting).release()
    expect(semaphore.available).toBe(1)
  })

  it('admits waiting callers when an owner resizes from inside its work', async () => {
    const semaphore = new Semaphore(1, { maxCapacity: 3 })
    const release = Promise.withResolvers<void>()
    const owner = semaphore.run(() => {
      semaphore.resize(3)
      return release.promise
    })
    expect(await semaphore.run(() => semaphore.inUse, { weight: 2 })).toBe(3)
    release.resolve()
    await owner
    expect(semaphore.available).toBe(3)
  })

  it('survives an expiry listener that resizes during the final check', async () => {
    const { time, advance } = lateClock()
    const scope = createCancellationScope({ deadline: Deadline.after(second, time), time })
    const semaphore = new Semaphore(2)
    const owner = take(semaphore, 2)
    const expired = semaphore.acquire({ weight: 2, scope }).catch((reason: unknown) => reason)
    const waits = [semaphore.acquire(), semaphore.acquire()]
    scope.signal.addEventListener('abort', () => semaphore.resize(1))
    owner.release()
    advance()
    expect(await expired).toBeInstanceOf(DeadlineExceededError)
    const first = await waits[0]
    first?.release()
    ;(await waits[1])?.release()
    expect(semaphore.capacity).toBe(1)
    expect(semaphore.available).toBe(1)
    expect(semaphore.pending).toBe(0)
  })

  it('leaves a closed semaphore as it is', async () => {
    const semaphore = new Semaphore(1, { maxCapacity: 2 })
    const owner = take(semaphore, 1)
    const waiting = semaphore.acquire().catch((reason: unknown) => reason)
    semaphore.close()
    expect(semaphore.pending).toBe(0)
    semaphore.resize(2)
    expect(semaphore.capacity).toBe(1)
    expect(() => semaphore.resize(3)).toThrow(RangeError)
    expect(await waiting).toBeInstanceOf(ClosedError)
    expect(owner.release()).toBe(true)
    expect(semaphore.inUse).toBe(0)
  })
})

for (const kind of ['signal', 'scope'] as const) {
  describe(`a weighted wait interrupted by a ${kind}`, () => {
    it('lets lighter callers through once a heavy head leaves', async () => {
      const semaphore = new Semaphore(3)
      const owner = take(semaphore, 1)
      const { options, interrupt } = interruption(kind)
      const heavy = semaphore.acquire({ ...options, weight: 3 }).catch((reason: unknown) => reason)
      const lights = [semaphore.acquire(), semaphore.acquire()]
      expect(semaphore.pending).toBe(3)
      interrupt('stopped')
      expect(semaphore.inUse).toBe(3)
      expect(semaphore.pending).toBe(2)
      expect(await heavy).toBe('stopped')
      for (const permit of await Promise.all(lights)) permit.release()
      owner.release()
      expect(semaphore.available).toBe(3)
    })

    it('returns the whole weight of a reservation, even above a reduced capacity', async () => {
      const semaphore = new Semaphore(3)
      const owner = take(semaphore, 3)
      const { options, interrupt } = interruption(kind)
      const heavy = semaphore.acquire({ ...options, weight: 3 }).catch((reason: unknown) => reason)
      const light = semaphore.acquire()
      owner.release()
      semaphore.resize(1)
      expect(semaphore.inUse).toBe(3)
      interrupt('stopped')
      expect(semaphore.inUse).toBe(1)
      expect(await heavy).toBe('stopped')
      ;(await light).release()
      expect(semaphore.inUse).toBe(0)
      expect(semaphore.pending).toBe(0)
    })
  })
}

it('reclaims reserved weight on closure while owners keep theirs', async () => {
  const semaphore = new Semaphore(5)
  const owner = take(semaphore, 2)
  const other = take(semaphore, 3)
  const waits = [3, 5].map((weight) =>
    semaphore.acquire({ weight }).catch((reason: unknown) => reason),
  )
  other.release()
  expect(semaphore.inUse).toBe(5)
  semaphore.close()
  expect(semaphore.inUse).toBe(2)
  expect(semaphore.pending).toBe(0)
  for (const reason of await Promise.all(waits)) expect(reason).toBeInstanceOf(ClosedError)
  owner.release()
  expect(semaphore.inUse).toBe(0)
})
