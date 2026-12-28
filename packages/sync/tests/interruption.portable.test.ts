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

function reasonOf(wait: Promise<void>): Promise<unknown> {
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
      expect(await Promise.all(waits.map(reasonOf))).toEqual([reason, reason])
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
      expect(await reasonOf(ready.wait({ signal }))).toBe('signal')
      expect(await reasonOf(ready.wait({ scope }))).toBe('scope')
      expect(await reasonOf(ready.wait({ signal, scope }))).toBe('scope')
      const active = createCancellationScope()
      expect(await reasonOf(ready.wait({ signal, scope: active }))).toBe('signal')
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
      expect(await reasonOf(wait)).toBe(first)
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
    expect(await reasonOf(wait)).toBe('signal')
  })

  it('leaves the signal and its other waiters untouched', async () => {
    const ready = new AsyncSignal()
    const scope = createCancellationScope()
    const interrupted = ready.wait({ scope })
    const other = ready.wait()
    scope.cancel('stopped')
    expect(await reasonOf(interrupted)).toBe('stopped')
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
    expect(await reasonOf(woken)).toBe('ready')
    expect(await reasonOf(closed)).toBeInstanceOf(ClosedError)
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
    for (const reason of await Promise.all(waits.map(reasonOf))) {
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
      expect(await reasonOf(wait)).toBeInstanceOf(DeadlineExceededError)
      expect(await reasonOf(ready.wait({ scope }))).toBeInstanceOf(DeadlineExceededError)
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
      expect(await reasonOf(wait)).toBeInstanceOf(DeadlineExceededError)
    },
  )

  it('rejects with the original reason of a scope that was cancelled and disposed', async () => {
    const ready = new AsyncSignal()
    const scope = createCancellationScope()
    scope.cancel('stopped')
    scope.dispose()
    expect(await reasonOf(ready.wait({ scope }))).toBe('stopped')
  })

  it('wakes the rest when an interruption found while setting reenters the signal', async () => {
    const { time, advance } = lateClock()
    const scope = createCancellationScope({ deadline: Deadline.after(second, time), time })
    const ready = new AsyncSignal()
    let nested: Promise<void> | undefined
    scope.signal.addEventListener('abort', () => {
      ready.reset()
      nested = ready.wait()
      ready.close()
    })
    const interrupted = ready.wait({ scope })
    const woken = ready.wait()
    advance()
    ready.set()
    expect(await reasonOf(interrupted)).toBeInstanceOf(DeadlineExceededError)
    expect(await reasonOf(woken)).toBe('ready')
    if (nested === undefined) throw new Error('Expected the listener to run')
    expect(await reasonOf(nested)).toBeInstanceOf(ClosedError)
  })

  it('rejects invalid interruption sources instead of throwing', async () => {
    const ready = new AsyncSignal()
    const invalid = [
      { signal: {} as AbortSignal },
      { scope: {} as CancellationScope },
    ] satisfies WaitOptions[]
    for (const options of invalid) {
      expect(await reasonOf(ready.wait(options))).toBeInstanceOf(TypeError)
    }
  })
})
