import { describe, expect, it } from '@fixture/test-runner'
import {
  createCancellationScope,
  DeadlineExceededError,
  type CancellationScope,
} from '@resiliencejs/cancellation'
import { Deadline, type TimeSource } from '@resiliencejs/time'
import { ClosedError, Semaphore, type Permit, type WaitOptions } from '../src/index.js'
import { interruption } from './interruption-source.js'
import { lateClock, second } from './late-clock.js'
import { microtasks } from './microtasks.js'
import { overdueCallers } from './overdue-callers.js'

function reasonOf(wait: Promise<unknown>): Promise<unknown> {
  return wait.then(
    () => 'fulfilled',
    (reason: unknown) => reason,
  )
}

/** A semaphore whose only permit is taken. */
function busy(): { readonly semaphore: Semaphore; readonly owner: Permit } {
  const semaphore = new Semaphore(1)
  const owner = semaphore.tryAcquire()
  if (!owner) throw new Error('Expected a free permit')
  return { semaphore, owner }
}

for (const kind of ['signal', 'scope'] as const) {
  describe(`a semaphore wait interrupted by a ${kind}`, () => {
    it('never starts when interrupted beforehand, even if a permit is free', async () => {
      const semaphore = new Semaphore(1)
      const { options, interrupt } = interruption(kind)
      interrupt('stopped')
      let started = false
      const work = () => {
        started = true
      }
      expect(await reasonOf(semaphore.acquire(options))).toBe('stopped')
      expect(await reasonOf(semaphore.run(work, options))).toBe('stopped')
      semaphore.close()
      expect(await reasonOf(semaphore.acquire(options))).toBe('stopped')
      expect(started).toBe(false)
      expect(semaphore.inUse).toBe(0)
    })

    it('leaves the queue without disturbing its neighbors', async () => {
      const { semaphore, owner } = busy()
      const { options, interrupt } = interruption(kind)
      const order: string[] = []
      const enter = (name: string) => () => order.push(name)
      const waits = [
        semaphore.run(enter('first')),
        semaphore.run(enter('interrupted'), options),
        semaphore.run(enter('second')),
        semaphore.run(enter('also interrupted'), options),
      ]
      interrupt('stopped')
      waits.push(semaphore.run(enter('third')))
      expect(semaphore.inUse).toBe(1)
      owner.release()
      expect(await Promise.all(waits.map(reasonOf))).toEqual([
        'fulfilled',
        'stopped',
        'fulfilled',
        'stopped',
        'fulfilled',
      ])
      expect(order).toEqual(['first', 'second', 'third'])
      expect(semaphore.available).toBe(1)
    })

    it('passes an interrupted grant to the next caller', async () => {
      const { semaphore, owner } = busy()
      const { options, interrupt } = interruption(kind)
      let started = false
      const acquired = semaphore.acquire(options)
      const ran = semaphore.run(() => {
        started = true
      }, options)
      const next = semaphore.acquire()
      owner.release()
      interrupt('stopped')
      expect(semaphore.inUse).toBe(1)
      expect(semaphore.tryAcquire()).toBeUndefined()
      expect(await Promise.all([acquired, ran].map(reasonOf))).toEqual(['stopped', 'stopped'])
      expect(started).toBe(false)
      expect((await next).release()).toBe(true)
      expect(semaphore.available).toBe(1)
    })

    it('returns an interrupted grant when nobody else is waiting', async () => {
      const { semaphore, owner } = busy()
      const { options, interrupt } = interruption(kind)
      const acquired = semaphore.acquire(options)
      owner.release()
      interrupt('stopped')
      expect(semaphore.available).toBe(1)
      expect(await reasonOf(acquired)).toBe('stopped')
    })

    it('keeps ownership once the acquisition fulfills, even before the caller resumes', async () => {
      const { semaphore, owner } = busy()
      const { options, interrupt } = interruption(kind)
      let resumed = false
      const acquired = semaphore.acquire(options).then((permit) => {
        resumed = true
        return permit
      })
      owner.release()
      // Runs after the grant is fulfilled and before the caller resumes.
      await Promise.resolve().then(() => {
        expect(resumed).toBe(false)
        interrupt('late')
        semaphore.close()
      })
      const permit = await acquired
      expect(permit.released).toBe(false)
      expect(semaphore.inUse).toBe(1)
      expect(permit.release()).toBe(true)
      expect(semaphore.inUse).toBe(0)
    })

    it('ignores an interruption or closure that the work itself makes as it starts', async () => {
      const { semaphore, owner } = busy()
      const { options, interrupt } = interruption(kind)
      const work = Promise.withResolvers<string>()
      const result = semaphore.run(() => {
        interrupt('late')
        semaphore.close()
        return work.promise
      }, options)
      owner.release()
      await Promise.resolve()
      expect(semaphore.inUse).toBe(1)
      work.resolve('done')
      expect(await result).toBe('done')
      expect(semaphore.inUse).toBe(0)
    })

    it('holds the permit until work that ignores the interruption finishes', async () => {
      for (const contended of [false, true]) {
        const { semaphore, owner } = busy()
        if (!contended) owner.release()
        const { options, interrupt } = interruption(kind)
        const started = Promise.withResolvers<void>()
        const work = Promise.withResolvers<string>()
        const result = semaphore.run(() => {
          started.resolve()
          return work.promise
        }, options)
        const next = semaphore.acquire()
        owner.release()
        await started.promise
        interrupt('late')
        semaphore.close()
        expect(await reasonOf(next)).toBeInstanceOf(ClosedError)
        expect(semaphore.inUse).toBe(1)
        work.resolve('done')
        expect(await result).toBe('done')
        expect(semaphore.inUse).toBe(0)
      }
    })
  })
}

describe('a semaphore wait', () => {
  it('keeps the first reason when a signal and a scope both interrupt a grant', async () => {
    for (const first of ['signal', 'scope'] as const) {
      const { semaphore, owner } = busy()
      const controller = new AbortController()
      const scope = createCancellationScope()
      const acquired = semaphore.acquire({ signal: controller.signal, scope })
      owner.release()
      if (first === 'signal') controller.abort('signal')
      scope.cancel('scope')
      controller.abort('signal')
      expect(await reasonOf(acquired)).toBe(first)
      expect(semaphore.available).toBe(1)
    }
  })

  it('passes on a grant whose deadline expired before its late timer fired', async () => {
    const { time, advance } = lateClock()
    const scope = createCancellationScope({ deadline: Deadline.after(second, time), time })
    const { semaphore, owner } = busy()
    let started = false
    const expired = semaphore.run(
      () => {
        started = true
      },
      { scope },
    )
    const next = semaphore.acquire()
    owner.release()
    advance()
    expect(await reasonOf(expired)).toBeInstanceOf(DeadlineExceededError)
    expect(started).toBe(false)
    await next
    expect(await reasonOf(semaphore.acquire({ scope }))).toBeInstanceOf(DeadlineExceededError)
  })

  it('survives an expiry listener that uses the semaphore during the final check', async () => {
    const { time, advance } = lateClock()
    const scope = createCancellationScope({ deadline: Deadline.after(second, time), time })
    const { semaphore, owner } = busy()
    const other = semaphore.acquire({ scope })
    const next = semaphore.acquire()
    let late: Promise<unknown> | undefined
    scope.signal.addEventListener('abort', () => {
      late = reasonOf(semaphore.acquire())
      semaphore.close()
    })
    owner.release()
    advance()
    expect(await reasonOf(other)).toBeInstanceOf(DeadlineExceededError)
    expect(await reasonOf(next)).toBeInstanceOf(ClosedError)
    expect(await late).toBeInstanceOf(ClosedError)
    expect(semaphore.inUse).toBe(0)
  })

  it('returns the grant and reports the failure when the clock of its scope fails', async () => {
    const { time: working } = lateClock()
    const failure = new Error('clock failed')
    let failing = false
    const time: TimeSource = {
      ...working,
      monotonicNow() {
        if (failing) throw failure
        return working.monotonicNow()
      },
    }
    const scope = createCancellationScope({ deadline: Deadline.after(second, time), time })
    const { semaphore, owner } = busy()
    const failed = semaphore.acquire({ scope })
    const next = semaphore.acquire()
    failing = true
    owner.release()
    expect(await reasonOf(failed)).toBe(failure)
    const closed = semaphore.acquire({ scope })
    expect(await reasonOf(closed)).toBe(failure)
    expect((await next).release()).toBe(true)
    expect(semaphore.available).toBe(1)
  })

  it('rejects invalid interruption sources without taking a permit', async () => {
    const semaphore = new Semaphore(1)
    const invalid = [
      { signal: {} as AbortSignal },
      { scope: {} as CancellationScope },
    ] satisfies WaitOptions[]
    for (const options of invalid) {
      expect(await reasonOf(semaphore.acquire(options))).toBeInstanceOf(TypeError)
      expect(await reasonOf(semaphore.run(() => 1, options))).toBeInstanceOf(TypeError)
    }
    expect(semaphore.available).toBe(1)
  })
})

describe('closing a semaphore', () => {
  it('rejects waiting callers and reclaims grants while owners keep their permits', async () => {
    const semaphore = new Semaphore(2)
    const [first, other] = [semaphore.tryAcquire(), semaphore.tryAcquire()]
    let started = false
    const work = () => {
      started = true
    }
    const waits = [semaphore.acquire(), semaphore.acquire(), semaphore.run(work)]
    first?.release()
    semaphore.close()
    // The grant is returned at once, and only the remaining owner is left.
    expect(semaphore.inUse).toBe(1)
    const reasons = await Promise.all(waits.map(reasonOf))
    for (const reason of reasons) expect(reason).toBeInstanceOf(ClosedError)
    expect(started).toBe(false)
    expect(other?.release()).toBe(true)
    expect(semaphore.inUse).toBe(0)
  })

  it('reports a deadline that expired before the closure even if its timer is late', async () => {
    const { time, advance } = lateClock()
    const scope = createCancellationScope({ deadline: Deadline.after(second, time), time })
    const { semaphore, owner } = busy()
    const granted = semaphore.acquire({ scope })
    const waiting = semaphore.acquire({ scope })
    const other = semaphore.acquire()
    owner.release()
    advance()
    semaphore.close()
    expect(semaphore.inUse).toBe(0)
    expect(await reasonOf(granted)).toBeInstanceOf(DeadlineExceededError)
    expect(await reasonOf(waiting)).toBeInstanceOf(DeadlineExceededError)
    expect(await reasonOf(other)).toBeInstanceOf(ClosedError)
  })

  it('interrupts overdue callers without nesting when their listeners close it too', async () => {
    const { semaphore, owner } = busy()
    const callers = overdueCallers(
      300,
      (options) => semaphore.acquire(options),
      () => semaphore.close(),
    )
    callers.expire()
    semaphore.close()
    // A close that nested once per caller would overflow the stack in a longer queue.
    expect(callers.depth()).toBe(1)
    await microtasks(10)
    expect(callers.outcomes().every((reason) => DeadlineExceededError.is(reason))).toBe(true)
    expect(semaphore.closed).toBe(true)
    expect(semaphore.inUse).toBe(1)
    owner.release()
    expect(semaphore.inUse).toBe(0)
  })
})
