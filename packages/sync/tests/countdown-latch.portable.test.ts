import { describe, expect, it } from '@fixture/test-runner'
import { createCancellationScope, DeadlineExceededError } from '@resiliencejs/cancellation'
import { ClosedError, CountdownLatch, type WaitOptions } from '../src/index.js'
import { interruption } from './interruption-source.js'
import { lateScope } from './late-clock.js'
import { microtasks } from './microtasks.js'
import { overdueCallers } from './overdue-callers.js'

/** The rejection reason, or `opened` if the wait fulfills. */
function outcomeOf(wait: Promise<void>): Promise<unknown> {
  return wait.then(
    () => 'opened',
    (reason: unknown) => reason,
  )
}

describe('CountdownLatch', () => {
  it('opens for every waiter in arrival order when the last report arrives', async () => {
    const latch = new CountdownLatch(2)
    const woken: string[] = []
    const waits = ['first', 'second', 'third'].map(async (name) => {
      await latch.wait()
      woken.push(name)
    })
    expect(latch.countDown()).toBe(true)
    await microtasks(5)
    expect(woken).toEqual([])
    expect(latch.countDown()).toBe(true)
    await Promise.all(waits)
    expect(woken).toEqual(['first', 'second', 'third'])
  })
  it('stays open for later waits and refuses further reports', async () => {
    const latch = new CountdownLatch(1)
    expect(latch.remaining).toBe(1)
    expect([latch.countDown(), latch.countDown(), latch.countDown()]).toEqual([true, false, false])
    expect(latch.remaining).toBe(0)
    await latch.wait()
    await latch.wait()
  })

  it('is open from the start when it needs no reports', async () => {
    const latch = new CountdownLatch(0)
    await latch.wait()
    expect(latch.countDown()).toBe(false)
    expect(latch.remaining).toBe(0)
  })

  it('rejects pending and future waits once closed, and refuses further reports', async () => {
    const latch = new CountdownLatch(2)
    latch.countDown()
    const pending = [latch.wait(), latch.wait()]
    latch.close()
    latch.close()
    expect(latch.countDown()).toBe(false)
    expect(latch.remaining).toBe(1)
    for (const outcome of await Promise.all([...pending, latch.wait()].map(outcomeOf))) {
      expect(outcome).toBeInstanceOf(ClosedError)
    }
  })

  it.each(['close', 'dispose'] as const)('stays open after %s', async (ending) => {
    const latch = new CountdownLatch(1)
    const pending = latch.wait()
    latch.countDown()
    if (ending === 'close') latch.close()
    else latch[Symbol.dispose]()
    await pending
    await latch.wait()
  })

  it('closes at the end of a using block', async () => {
    let wait: Promise<void>
    {
      using latch = new CountdownLatch(1)
      wait = latch.wait()
    }
    expect(await outcomeOf(wait)).toBeInstanceOf(ClosedError)
  })

  it.each([-1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1])(
    'rejects a count of %d',
    (count) => {
      expect(() => new CountdownLatch(count)).toThrow(RangeError)
    },
  )

  it('rejects a count that is not a number', () => {
    expect(() => new CountdownLatch('2' as unknown as number)).toThrow(TypeError)
  })
})

describe('an interrupted wait for a CountdownLatch', () => {
  it.each(['signal', 'scope'] as const)(
    'ends by its %s without changing the count or the other waits',
    async (kind) => {
      const latch = new CountdownLatch(2)
      const { options, interrupt } = interruption(kind)
      const interrupted = latch.wait(options)
      const other = latch.wait()
      interrupt('stopped')
      expect(await outcomeOf(interrupted)).toBe('stopped')
      expect(latch.remaining).toBe(2)
      expect([latch.countDown(), latch.countDown(), latch.countDown()]).toEqual([true, true, false])
      await other
    },
  )

  it.each(['counting', 'open', 'closed'])(
    'rejects at once if already interrupted while the latch is %s',
    async (state) => {
      const latch = new CountdownLatch(1)
      if (state === 'open') latch.countDown()
      if (state === 'closed') latch.close()
      for (const kind of ['signal', 'scope'] as const) {
        const { options, interrupt } = interruption(kind)
        interrupt('stopped')
        expect(await outcomeOf(latch.wait(options))).toBe('stopped')
      }
      expect(latch.remaining).toBe(state === 'open' ? 0 : 1)
    },
  )

  it('keeps the opening that came before the interruption', async () => {
    const latch = new CountdownLatch(1)
    const { options, interrupt } = interruption('signal')
    const wait = latch.wait(options)
    latch.countDown()
    interrupt('late')
    await wait
  })

  it.each(['countDown', 'close'] as const)(
    'reports a deadline that expired before %s even if its timer is late',
    async (action) => {
      const { scope, expire } = lateScope()
      const latch = new CountdownLatch(1)
      const options: WaitOptions = { scope }
      const wait = latch.wait(options)
      expire()
      latch[action]()
      expect(await outcomeOf(wait)).toBeInstanceOf(DeadlineExceededError)
    },
  )

  it.each(['signal', 'scope'] as const)(
    'keeps the reason of a %s whose own listener makes the last report',
    async (kind) => {
      const controller = new AbortController()
      const scope = createCancellationScope()
      const latch = new CountdownLatch(1)
      const reports: boolean[] = []
      const source = kind === 'signal' ? controller.signal : scope.signal
      source.addEventListener('abort', () => reports.push(latch.countDown()))
      const interrupted = latch.wait({ signal: controller.signal, scope })
      const other = latch.wait()
      if (kind === 'signal') controller.abort('stopped')
      else scope.cancel('stopped')
      expect(reports).toEqual([true])
      expect(await outcomeOf(interrupted)).toBe('stopped')
      await other
    },
  )

  it('stays closed when the listener of an overdue deadline reports during close', async () => {
    const { scope, expire } = lateScope()
    const latch = new CountdownLatch(1)
    const waits = [latch.wait({ scope }), latch.wait()]
    const reports: boolean[] = []
    scope.signal.addEventListener('abort', () => {
      reports.push(latch.countDown())
      waits.push(latch.wait())
    })
    expire()
    latch.close()
    expect(reports).toEqual([false])
    expect(latch.remaining).toBe(1)
    const [overdue, ...others] = await Promise.all([...waits, latch.wait()].map(outcomeOf))
    expect(overdue).toBeInstanceOf(DeadlineExceededError)
    expect(others.map((outcome) => ClosedError.is(outcome))).toEqual([true, true, true])
  })

  it('stays open when the listener of an overdue deadline closes it during the last report', async () => {
    const { scope, expire } = lateScope()
    const latch = new CountdownLatch(1)
    const waits = [latch.wait({ scope }), latch.wait()]
    const reports: boolean[] = []
    scope.signal.addEventListener('abort', () => {
      latch.close()
      reports.push(latch.countDown())
      waits.push(latch.wait())
    })
    expire()
    reports.push(latch.countDown())
    expect(reports).toEqual([false, true])
    const [overdue, ...others] = await Promise.all([...waits, latch.wait()].map(outcomeOf))
    expect(overdue).toBeInstanceOf(DeadlineExceededError)
    expect(others).toEqual(['opened', 'opened', 'opened'])
  })

  it('interrupts overdue callers without nesting when their listeners close it too', async () => {
    const latch = new CountdownLatch(2)
    const callers = overdueCallers(
      300,
      (options) => latch.wait(options),
      () => latch.close(),
    )
    callers.expire()
    latch.close()
    // A close that nested once per caller would overflow the stack in a longer queue.
    expect(callers.depth()).toBe(1)
    await microtasks(10)
    expect(callers.outcomes().every((reason) => DeadlineExceededError.is(reason))).toBe(true)
    expect(latch.countDown()).toBe(false)
  })

  it('interrupts overdue callers without nesting when their listeners report the opening count', async () => {
    const latch = new CountdownLatch(1)
    const callers = overdueCallers(
      300,
      (options) => latch.wait(options),
      () => {
        latch.countDown()
      },
    )
    callers.expire()
    latch.countDown()
    // Reports that nested once per caller would overflow the stack in a longer queue.
    expect(callers.depth()).toBe(1)
    await microtasks(10)
    expect(callers.outcomes().every((reason) => DeadlineExceededError.is(reason))).toBe(true)
  })
})
