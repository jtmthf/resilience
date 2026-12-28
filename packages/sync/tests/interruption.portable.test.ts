import { describe, expect, it } from '@fixture/test-runner'
import {
  createCancellationScope,
  DeadlineExceededError,
  type CancellationScope,
} from '@resiliencejs/cancellation'
import { Deadline, Duration, type TimeSource } from '@resiliencejs/time'
import { createVirtualClock } from '@resiliencejs/time/testing'
import { AsyncSignal, ClosedError, type WaitOptions } from '../src/index.js'

const second = Duration.seconds(1)

/** The rejection reason, or `ready` if the wait fulfills. */
function outcomeOf(wait: Promise<void>): Promise<unknown> {
  return wait.then(
    () => 'ready',
    (reason: unknown) => reason,
  )
}

/** A clock whose timers never fire, so only reading the time reveals an expiry. */
function lateClock(): {
  readonly time: TimeSource
  readonly advance: () => void
  readonly advanceAfterNextRead: () => void
} {
  const clock = createVirtualClock()
  let advancing = false
  const time: TimeSource = {
    wallNow: () => clock.wallNow(),
    monotonicNow() {
      const now = clock.monotonicNow()
      if (advancing) clock.advanceBy(second)
      advancing = false
      return now
    },
    schedule: () => ({ cancel() {} }),
    sleep: (delay, signal) => clock.sleep(delay, signal),
  }
  return {
    time,
    advance: () => clock.advanceBy(second),
    advanceAfterNextRead: () => {
      advancing = true
    },
  }
}

/** A scope whose clock can start to fail after a number of further reads. */
function failingScope(): {
  readonly scope: CancellationScope
  readonly failure: Error
  readonly failAfter: (reads: number) => void
} {
  const { time: working } = lateClock()
  const failure = new Error('clock failed')
  let remaining = Infinity
  const time: TimeSource = {
    ...working,
    monotonicNow() {
      if (remaining === 0) throw failure
      remaining -= 1
      return working.monotonicNow()
    },
  }
  const scope = createCancellationScope({ deadline: Deadline.after(second, time), time })
  return {
    scope,
    failure,
    failAfter: (reads) => {
      remaining = reads
    },
  }
}

describe('an interruptible wait', () => {
  it.each([false, null, 0, '', 'stopped'])(
    'rejects with the original reason %j from a signal or a scope',
    async (reason) => {
      const ready = new AsyncSignal()
      const controller = new AbortController()
      const scope = createCancellationScope()
      const waits = [ready.wait({ signal: controller.signal }), ready.wait({ scope })]
      controller.abort(reason)
      scope.cancel(reason)
      expect(await Promise.all(waits.map(outcomeOf))).toEqual([reason, reason])
    },
  )

  it.each(['unset', 'set', 'closed'])(
    'rejects when already interrupted, even if the signal is %s',
    async (state) => {
      const ready = new AsyncSignal()
      if (state === 'set') ready.set()
      if (state === 'closed') ready.close()
      const scope = createCancellationScope()
      scope.cancel('scope')
      const signal = AbortSignal.abort('signal')
      expect(await outcomeOf(ready.wait({ signal }))).toBe('signal')
      expect(await outcomeOf(ready.wait({ scope }))).toBe('scope')
      expect(await outcomeOf(ready.wait({ signal, scope }))).toBe('scope')
      const active = createCancellationScope()
      expect(await outcomeOf(ready.wait({ signal, scope: active }))).toBe('signal')
    },
  )

  it('keeps the first reason when both a signal and a scope can interrupt', async () => {
    const ready = new AsyncSignal()
    const interruptions: [string, (abort: () => void, cancel: () => void) => void][] = [
      [
        'signal',
        (abort, cancel) => {
          abort()
          cancel()
        },
      ],
      [
        'scope',
        (abort, cancel) => {
          cancel()
          abort()
        },
      ],
    ]
    for (const [first, interrupt] of interruptions) {
      const controller = new AbortController()
      const scope = createCancellationScope()
      const wait = ready.wait({ signal: controller.signal, scope })
      interrupt(
        () => controller.abort('signal'),
        () => scope.cancel('scope'),
      )
      expect(await outcomeOf(wait)).toBe(first)
    }
  })

  it('keeps the reason of a signal whose own listener cancels the scope', async () => {
    const ready = new AsyncSignal()
    const controller = new AbortController()
    const scope = createCancellationScope()
    controller.signal.addEventListener('abort', (event) => {
      event.stopImmediatePropagation()
      scope.cancel('scope')
      ready.set()
    })
    const wait = ready.wait({ signal: controller.signal, scope })
    controller.abort('signal')
    expect(await outcomeOf(wait)).toBe('signal')
  })

  it('leaves the signal and its other waiters untouched', async () => {
    const ready = new AsyncSignal()
    const scope = createCancellationScope()
    const interrupted = ready.wait({ scope })
    const other = ready.wait()
    scope.cancel('stopped')
    expect(await outcomeOf(interrupted)).toBe('stopped')
    ready.set()
    await other
    await ready.wait()
  })

  it('keeps a wake or closure that came before the interruption', async () => {
    const ready = new AsyncSignal()
    const scope = createCancellationScope()
    const woken = ready.wait({ scope })
    ready.set()
    ready.reset()
    const closed = ready.wait({ scope })
    ready.close()
    scope.cancel('late')
    expect(await outcomeOf(woken)).toBe('ready')
    expect(await outcomeOf(closed)).toBeInstanceOf(ClosedError)
  })

  it('expires with the deadline inherited from its scope without another timer', async () => {
    const time = createVirtualClock()
    const parent = createCancellationScope({ deadline: Deadline.after(second, time), time })
    const scope = createCancellationScope({ parent })
    const ready = new AsyncSignal()
    const waits = Array.from({ length: 3 }, () => ready.wait({ scope }))
    expect(time.pendingTimerCount).toBe(1)
    time.advanceBy(second)
    expect(time.pendingTimerCount).toBe(0)
    for (const reason of await Promise.all(waits.map(outcomeOf))) {
      expect(reason).toBeInstanceOf(DeadlineExceededError)
      expect(reason).toBe(scope.cancellation?.reason)
    }
  })

  it.each(['set', 'close'] as const)(
    'reports a deadline that expired before %s even if its timer is late',
    async (action) => {
      const { time, advance } = lateClock()
      const scope = createCancellationScope({ deadline: Deadline.after(second, time), time })
      const ready = new AsyncSignal()
      const wait = ready.wait({ scope })
      advance()
      ready[action]()
      expect(await outcomeOf(wait)).toBeInstanceOf(DeadlineExceededError)
      expect(await outcomeOf(ready.wait({ scope }))).toBeInstanceOf(DeadlineExceededError)
    },
  )

  it.each(['keeps', 'disposes'])(
    'reports a deadline that expires while the wait starts and whose listener %s the scope',
    async (action) => {
      const { time, advanceAfterNextRead } = lateClock()
      const scope = createCancellationScope({ deadline: Deadline.after(second, time), time })
      if (action === 'disposes') scope.signal.addEventListener('abort', () => scope.dispose())
      const ready = new AsyncSignal()
      advanceAfterNextRead()
      const wait = ready.wait({ scope })
      ready.set()
      expect(await outcomeOf(wait)).toBeInstanceOf(DeadlineExceededError)
    },
  )

  it('rejects with the original reason of a scope that was cancelled and disposed', async () => {
    const ready = new AsyncSignal()
    const scope = createCancellationScope()
    scope.cancel('stopped')
    scope.dispose()
    expect(await outcomeOf(ready.wait({ scope }))).toBe('stopped')
  })

  it.each([
    ['set', 'overdue first'],
    ['set', 'overdue last'],
    ['close', 'overdue first'],
    ['close', 'overdue last'],
  ] as const)(
    'on %s, applies what an overdue deadline interrupts whatever the arrival order (%s)',
    async (action, order) => {
      const { time, advance } = lateClock()
      const scope = createCancellationScope({ deadline: Deadline.after(second, time), time })
      const controller = new AbortController()
      scope.signal.addEventListener('abort', () => controller.abort('stopped too'))
      const ready = new AsyncSignal()
      const start = {
        overdue: () => ready.wait({ scope }),
        stopped: () => ready.wait({ signal: controller.signal }),
      }
      const early = order === 'overdue last' ? start.stopped() : undefined
      const overdue = start.overdue()
      const stopped = early ?? start.stopped()
      advance()
      ready[action]()
      expect(await outcomeOf(overdue)).toBeInstanceOf(DeadlineExceededError)
      expect(await outcomeOf(stopped)).toBe('stopped too')
    },
  )

  it('wakes every waiter when a deadline expires just after the set', async () => {
    const { time, advanceAfterNextRead } = lateClock()
    const scope = createCancellationScope({ deadline: Deadline.after(second, time), time })
    const controller = new AbortController()
    scope.signal.addEventListener('abort', () => controller.abort('late'))
    const ready = new AsyncSignal()
    const waits = [ready.wait({ scope }), ready.wait({ signal: controller.signal })]
    advanceAfterNextRead()
    ready.set()
    expect(scope.cancellation?.source).toBe('deadline')
    expect(await Promise.all(waits.map(outcomeOf))).toEqual(['ready', 'ready'])
  })

  it('applies a reset, wait or closure made by the listener of an overdue deadline first', async () => {
    for (const closes of [false, true]) {
      const { time, advance } = lateClock()
      const scope = createCancellationScope({ deadline: Deadline.after(second, time), time })
      const ready = new AsyncSignal()
      const waits = [ready.wait({ scope }), ready.wait()]
      scope.signal.addEventListener('abort', () => {
        ready.reset()
        waits.push(ready.wait())
        if (closes) ready.close()
      })
      advance()
      ready.set()
      const [interrupted, ...others] = await Promise.all(waits.map(outcomeOf))
      expect(interrupted).toBeInstanceOf(DeadlineExceededError)
      expect(others.map((outcome) => (ClosedError.is(outcome) ? 'closed' : outcome))).toEqual(
        closes ? ['closed', 'closed'] : ['ready', 'ready'],
      )
    }
  })

  it.each(['unset', 'set', 'closed'])(
    'rejects invalid interruption sources instead of throwing when %s',
    async (state) => {
      const ready = new AsyncSignal()
      if (state === 'set') ready.set()
      if (state === 'closed') ready.close()
      const invalid = [
        { signal: {} as AbortSignal },
        { scope: {} as CancellationScope },
      ] satisfies WaitOptions[]
      for (const options of invalid) {
        expect(await outcomeOf(ready.wait(options))).toBeInstanceOf(TypeError)
      }
    },
  )

  it('rejects when the time source of its scope fails', async () => {
    const { scope, failure, failAfter } = failingScope()
    failAfter(0)
    expect(await outcomeOf(new AsyncSignal().wait({ scope }))).toBe(failure)
  })

  it.each(['set', 'close'] as const)(
    'fails only the wait whose time source fails before %s',
    async (action) => {
      const { scope, failure, failAfter } = failingScope()
      const ready = new AsyncSignal()
      const waits = [ready.wait(), ready.wait({ scope }), ready.wait()]
      failAfter(0)
      ready[action]()
      const [first, failed, last] = await Promise.all(waits.map(outcomeOf))
      expect(failed).toBe(failure)
      for (const outcome of [first, last, await outcomeOf(ready.wait())]) {
        expect(ClosedError.is(outcome) ? 'close' : outcome).toBe(
          action === 'set' ? 'ready' : 'close',
        )
      }
    },
  )
})
