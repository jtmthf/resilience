import { describe, expect, it } from '@fixture/test-runner'
import { createCancellationScope, DeadlineExceededError } from '@resiliencejs/cancellation'
import { Deadline, type TimeSource } from '@resiliencejs/time'
import { Barrier, BrokenBarrierError, ClosedError } from '../src/index.js'
import { interruption } from './interruption-source.js'
import { lateClock, lateScope, second } from './late-clock.js'
import { microtasks } from './microtasks.js'
import { overdueCallers } from './overdue-callers.js'

/** The rejection reason, or `released` if the round completes. */
function outcomeOf(arrival: Promise<void>): Promise<unknown> {
  return arrival.then(
    () => 'released',
    (reason: unknown) => reason,
  )
}

/** Expects a broken round and returns what broke it. */
async function causeOf(arrival: Promise<void>): Promise<unknown> {
  const outcome = await outcomeOf(arrival)
  if (!(outcome instanceof BrokenBarrierError)) throw new Error('Expected a broken round')
  return outcome.cause
}

/** Expects the barrier to complete a round. */
async function expectUsable(barrier: Barrier): Promise<void> {
  expect(barrier.broken).toBe(false)
  await Promise.all([barrier.arriveAndWait(), barrier.arriveAndWait()])
}

describe('Barrier', () => {
  it('releases every participant in arrival order when the last one arrives', async () => {
    const barrier = new Barrier(3)
    const released: string[] = []
    const arrive = async (name: string) => {
      await barrier.arriveAndWait()
      released.push(name)
    }
    const early = [arrive('first'), arrive('second')]
    await microtasks(5)
    expect(released).toEqual([])
    await Promise.all([...early, arrive('third')])
    expect(released).toEqual(['first', 'second', 'third'])
  })

  it('starts a fresh round after each one completes', async () => {
    const barrier = new Barrier(2)
    const log: string[] = []
    const work = async (name: string) => {
      for (let round = 1; round <= 3; round++) {
        log.push(`${name}${round}`)
        await barrier.arriveAndWait()
      }
    }
    await Promise.all([work('a'), work('b')])
    expect(log).toEqual(['a1', 'b1', 'a2', 'b2', 'a3', 'b3'])
  })

  it('keeps an extra arrival waiting for the next round', async () => {
    const barrier = new Barrier(2)
    await Promise.all([barrier.arriveAndWait(), barrier.arriveAndWait()])
    let released = false
    const extra = barrier.arriveAndWait().then(() => {
      released = true
    })
    await microtasks(5)
    expect(released).toBe(false)
    await barrier.arriveAndWait()
    await extra
  })

  it('never waits when it needs a single participant', async () => {
    const barrier = new Barrier(1)
    await barrier.arriveAndWait()
    await barrier.arriveAndWait()
  })

  it.each([0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1])(
    'rejects %d participants',
    (participants) => {
      expect(() => new Barrier(participants)).toThrow(RangeError)
    },
  )

  it('rejects a participant count that is not a number', () => {
    expect(() => new Barrier('2' as unknown as number)).toThrow(TypeError)
  })
})

describe('an interrupted participant of a Barrier', () => {
  it.each(['signal', 'scope'] as const)(
    'keeps the reason of its %s and breaks the round for its peers and later arrivals',
    async (kind) => {
      const barrier = new Barrier(3)
      const { options, interrupt } = interruption(kind)
      const interrupted = barrier.arriveAndWait(options)
      const peer = barrier.arriveAndWait()
      expect(barrier.broken).toBe(false)
      interrupt('stopped')
      expect(barrier.broken).toBe(true)
      const late = barrier.arriveAndWait()
      expect(await outcomeOf(interrupted)).toBe('stopped')
      expect(await causeOf(peer)).toBe('stopped')
      expect(await causeOf(late)).toBe('stopped')
    },
  )

  it.each(['signal', 'scope'] as const)(
    'breaks the round even if its %s had ended before it arrived',
    async (kind) => {
      const barrier = new Barrier(3)
      const peer = barrier.arriveAndWait()
      const { options, interrupt } = interruption(kind)
      interrupt('stopped')
      const interrupted = barrier.arriveAndWait(options)
      expect(barrier.broken).toBe(true)
      expect(await outcomeOf(interrupted)).toBe('stopped')
      expect(await causeOf(peer)).toBe('stopped')
    },
  )

  it('breaks the round if its arrival is invalid, so that its peers do not wait for it', async () => {
    const barrier = new Barrier(2)
    const peer = barrier.arriveAndWait()
    const invalid = await outcomeOf(barrier.arriveAndWait({ signal: {} as AbortSignal }))
    expect(invalid).toBeInstanceOf(TypeError)
    expect(await causeOf(peer)).toBe(invalid)
  })

  it('breaks the round when its deadline passes while it arrives', async () => {
    const { time, advanceAfterNextRead } = lateClock()
    const scope = createCancellationScope({ deadline: Deadline.after(second, time), time })
    const barrier = new Barrier(3)
    const peer = barrier.arriveAndWait()
    advanceAfterNextRead()
    const reason = await outcomeOf(barrier.arriveAndWait({ scope }))
    expect(reason).toBeInstanceOf(DeadlineExceededError)
    expect(barrier.broken).toBe(true)
    expect(await causeOf(peer)).toBe(reason)
  })

  it('breaks the round when its clock fails while it arrives', async () => {
    const { time: clock } = lateClock()
    const failure = new Error('clock failed')
    let readsLeft = Infinity
    const time: TimeSource = {
      wallNow: () => clock.wallNow(),
      monotonicNow() {
        if (readsLeft-- <= 0) throw failure
        return clock.monotonicNow()
      },
      schedule: (delay, callback) => clock.schedule(delay, callback),
      sleep: (delay, signal) => clock.sleep(delay, signal),
    }
    const scope = createCancellationScope({ deadline: Deadline.after(second, time), time })
    const barrier = new Barrier(3)
    const peer = barrier.arriveAndWait()
    readsLeft = 1
    expect(await outcomeOf(barrier.arriveAndWait({ scope }))).toBe(failure)
    expect(barrier.broken).toBe(true)
    expect(await causeOf(peer)).toBe(failure)
  })

  it('keeps its reason if a listener interrupts it as it makes the final arrival', async () => {
    const { scope, expire } = lateScope()
    const controller = new AbortController()
    scope.signal.addEventListener('abort', () => controller.abort('stopped too'))
    const barrier = new Barrier(2)
    const overdue = barrier.arriveAndWait({ scope })
    expire()
    const last = barrier.arriveAndWait({ signal: controller.signal })
    expect(await outcomeOf(last)).toBe('stopped too')
    expect(await outcomeOf(overdue)).toBeInstanceOf(DeadlineExceededError)
  })

  it('leaves the reason to each of several interrupted participants', async () => {
    const barrier = new Barrier(4)
    const first = interruption('signal')
    const parent = createCancellationScope()
    const shared = [
      barrier.arriveAndWait({ scope: parent }),
      barrier.arriveAndWait({ scope: createCancellationScope({ parent }) }),
    ]
    const other = barrier.arriveAndWait(first.options)
    parent.cancel('shared')
    first.interrupt('late')
    expect(await Promise.all(shared.map(outcomeOf))).toEqual(['shared', 'shared'])
    expect(await causeOf(other)).toBe('shared')
  })

  it('leaves the next round alone when it is interrupted after its release', async () => {
    const barrier = new Barrier(2)
    const { options, interrupt } = interruption('signal')
    const released = [barrier.arriveAndWait(options), barrier.arriveAndWait()]
    const next = barrier.arriveAndWait()
    interrupt('late')
    await Promise.all(released)
    expect(barrier.broken).toBe(false)
    await barrier.arriveAndWait()
    await next
  })

  it('breaks the round at the final arrival if its deadline had passed, even if its timer is late', async () => {
    const { scope, expire } = lateScope()
    const barrier = new Barrier(3)
    const peer = barrier.arriveAndWait()
    const overdue = barrier.arriveAndWait({ scope })
    expire()
    const last = barrier.arriveAndWait()
    expect(barrier.broken).toBe(true)
    const reason = await outcomeOf(overdue)
    expect(reason).toBeInstanceOf(DeadlineExceededError)
    expect([await causeOf(peer), await causeOf(last)]).toEqual([reason, reason])
  })

  it.each(['signal', 'scope'] as const)(
    'breaks the round even if a listener of its %s makes the final arrival',
    async (kind) => {
      const controller = new AbortController()
      const scope = createCancellationScope()
      const barrier = new Barrier(2)
      const arrivals: Promise<void>[] = []
      const source = kind === 'signal' ? controller.signal : scope.signal
      source.addEventListener('abort', () => {
        arrivals.push(barrier.arriveAndWait(), barrier.arriveAndWait())
      })
      const interrupted = barrier.arriveAndWait({ signal: controller.signal, scope })
      if (kind === 'signal') controller.abort('stopped')
      else scope.cancel('stopped')
      expect(await outcomeOf(interrupted)).toBe('stopped')
      expect(await Promise.all(arrivals.map(causeOf))).toEqual(['stopped', 'stopped'])
    },
  )

  it('leaves the round alone that a listener opened while it arrived', async () => {
    const { scope, expire } = lateScope()
    const barrier = new Barrier(2)
    const next: Promise<void>[] = []
    const old = barrier.arriveAndWait()
    scope.signal.addEventListener('abort', () => {
      barrier.reset()
      next.push(barrier.arriveAndWait())
    })
    expire()
    const overdue = barrier.arriveAndWait({ scope })
    expect(await outcomeOf(overdue)).toBeInstanceOf(DeadlineExceededError)
    expect(await causeOf(old)).toBeUndefined()
    expect(barrier.broken).toBe(false)
    await barrier.arriveAndWait()
    await Promise.all(next)
  })
})

describe('resetting a Barrier', () => {
  it('accepts arrivals again after a round broke', async () => {
    const barrier = new Barrier(2)
    const { options, interrupt } = interruption('signal')
    const interrupted = barrier.arriveAndWait(options)
    interrupt('stopped')
    expect(await outcomeOf(interrupted)).toBe('stopped')
    barrier.reset()
    await expectUsable(barrier)
  })

  it('breaks an occupied round without a cause before it opens the next', async () => {
    const barrier = new Barrier(3)
    const old = [barrier.arriveAndWait(), barrier.arriveAndWait()]
    barrier.reset()
    const next = [barrier.arriveAndWait(), barrier.arriveAndWait()]
    for (const arrival of old) expect(await causeOf(arrival)).toBeUndefined()
    expect(barrier.broken).toBe(false)
    await Promise.all([...next, barrier.arriveAndWait()])
  })

  it('changes nothing while nobody waits', async () => {
    const barrier = new Barrier(2)
    barrier.reset()
    await expectUsable(barrier)
  })

  it('names an earlier interruption as the cause even if its timer is late', async () => {
    const { scope, expire } = lateScope()
    const barrier = new Barrier(3)
    const overdue = barrier.arriveAndWait({ scope })
    const peer = barrier.arriveAndWait()
    expire()
    barrier.reset()
    const reason = await outcomeOf(overdue)
    expect(reason).toBeInstanceOf(DeadlineExceededError)
    expect(await causeOf(peer)).toBe(reason)
    await Promise.all([barrier.arriveAndWait(), barrier.arriveAndWait(), barrier.arriveAndWait()])
  })

  it('keeps the round that a listener already opened', async () => {
    const { scope, expire } = lateScope()
    const barrier = new Barrier(2)
    const next: Promise<void>[] = []
    scope.signal.addEventListener('abort', () => {
      barrier.reset()
      next.push(barrier.arriveAndWait())
    })
    const overdue = barrier.arriveAndWait({ scope })
    expire()
    barrier.reset()
    expect(await outcomeOf(overdue)).toBeInstanceOf(DeadlineExceededError)
    await barrier.arriveAndWait()
    await Promise.all(next)
  })
})

describe('a reset whose listener resets first', () => {
  it('keeps the breakage of the round that the listener opened', async () => {
    const { scope, expire } = lateScope()
    const barrier = new Barrier(2)
    const next: Promise<void>[] = []
    scope.signal.addEventListener('abort', () => {
      barrier.reset()
      next.push(barrier.arriveAndWait({ signal: AbortSignal.abort('stopped') }))
    })
    const overdue = barrier.arriveAndWait({ scope })
    expire()
    barrier.reset()
    expect(barrier.broken).toBe(true)
    expect(await outcomeOf(overdue)).toBeInstanceOf(DeadlineExceededError)
    expect(await Promise.all(next.map(outcomeOf))).toEqual(['stopped'])
    expect(await causeOf(barrier.arriveAndWait())).toBe('stopped')
  })
})

describe('closing a Barrier', () => {
  it('rejects pending and future arrivals for good', async () => {
    const barrier = new Barrier(3)
    const arrivals = [barrier.arriveAndWait(), barrier.arriveAndWait()]
    barrier.close()
    barrier.close()
    barrier.reset()
    arrivals.push(barrier.arriveAndWait())
    for (const outcome of await Promise.all(arrivals.map(outcomeOf))) {
      expect(outcome).toBeInstanceOf(ClosedError)
    }
    expect(barrier.broken).toBe(false)
  })

  it('replaces breakage', async () => {
    const barrier = new Barrier(2)
    await outcomeOf(barrier.arriveAndWait({ signal: AbortSignal.abort('stopped') }))
    barrier.close()
    expect(barrier.broken).toBe(false)
    expect(await outcomeOf(barrier.arriveAndWait())).toBeInstanceOf(ClosedError)
  })

  it('still reports the reason of an arrival that is already interrupted', async () => {
    const barrier = new Barrier(2)
    barrier.close()
    const signal = AbortSignal.abort('stopped')
    expect(await outcomeOf(barrier.arriveAndWait({ signal }))).toBe('stopped')
  })

  it('leaves a completed round alone', async () => {
    const barrier = new Barrier(2)
    const arrivals = [barrier.arriveAndWait(), barrier.arriveAndWait()]
    barrier.close()
    await Promise.all(arrivals)
  })

  it('happens at the end of a using block', async () => {
    let arrival: Promise<void>
    {
      using barrier = new Barrier(2)
      arrival = barrier.arriveAndWait()
    }
    expect(await outcomeOf(arrival)).toBeInstanceOf(ClosedError)
  })

  it('breaks the round first if a deadline had passed, even if its timer is late', async () => {
    const { scope, expire } = lateScope()
    const barrier = new Barrier(3)
    const overdue = barrier.arriveAndWait({ scope })
    const peer = barrier.arriveAndWait()
    expire()
    barrier.close()
    const reason = await outcomeOf(overdue)
    expect(reason).toBeInstanceOf(DeadlineExceededError)
    expect(await causeOf(peer)).toBe(reason)
    expect(await outcomeOf(barrier.arriveAndWait())).toBeInstanceOf(ClosedError)
  })

  it('wins over the final arrival whose listener closes it', async () => {
    const { scope, expire } = lateScope()
    const barrier = new Barrier(2)
    scope.signal.addEventListener('abort', () => barrier.close())
    const overdue = barrier.arriveAndWait({ scope })
    expire()
    const last = barrier.arriveAndWait()
    const reason = await outcomeOf(overdue)
    expect(reason).toBeInstanceOf(DeadlineExceededError)
    expect(await causeOf(last)).toBe(reason)
    expect(await outcomeOf(barrier.arriveAndWait())).toBeInstanceOf(ClosedError)
  })

  it('interrupts overdue callers one after another when their listeners close it too', async () => {
    const barrier = new Barrier(301)
    const callers = overdueCallers(
      300,
      (options) => barrier.arriveAndWait(options),
      () => barrier.close(),
    )
    callers.expire()
    barrier.close()
    // The interrupted participant breaks the round before any listener can close it, so
    // one closure reaches everyone instead of nesting once per caller.
    expect(callers.depth()).toBe(1)
    await microtasks(10)
    expect(callers.outcomes().every((reason) => DeadlineExceededError.is(reason))).toBe(true)
  })
})

describe('BrokenBarrierError', () => {
  it('has a stable code and a guard that recognizes other copies', () => {
    const error = new BrokenBarrierError(undefined, { cause: 'stopped' })
    expect([error.name, error.code, error.cause]).toEqual([
      'BrokenBarrierError',
      'ERR_BROKEN_BARRIER',
      'stopped',
    ])
    expect(BrokenBarrierError.is(error)).toBe(true)
    expect(BrokenBarrierError.is({ [Symbol.for('@resiliencejs/BrokenBarrierError')]: true })).toBe(
      true,
    )
    expect(BrokenBarrierError.is(new ClosedError())).toBe(false)
  })
})
