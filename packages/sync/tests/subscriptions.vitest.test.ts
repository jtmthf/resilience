import { createCancellationScope } from '@resiliencejs/cancellation'
import { Deadline, Duration, type TimeSource } from '@resiliencejs/time'
import { createVirtualClock } from '@resiliencejs/time/testing'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { AsyncSignal } from '../src/index.js'

function spyOnHost() {
  return {
    // Every subscription to a signal composes it first (ADR 0007).
    compose: vi.spyOn(AbortSignal, 'any'),
    timer: vi.spyOn(globalThis, 'setTimeout'),
    monotonic: vi.spyOn(performance, 'now'),
  }
}

let host: ReturnType<typeof spyOnHost>

beforeEach(() => {
  host = spyOnHost()
})

afterEach(() => vi.restoreAllMocks())

function expectHostUnused(): void {
  for (const spy of Object.values(host)) expect(spy).not.toHaveBeenCalled()
}

it('subscribes to nothing when a wait cannot be interrupted or never pends', async () => {
  const ready = new AsyncSignal()
  const { signal } = new AbortController()
  const scope = createCancellationScope()
  const plain = ready.wait()
  await expect(ready.wait({ signal: AbortSignal.abort('stopped') })).rejects.toBe('stopped')
  ready.set()
  await plain
  await ready.wait({ signal, scope })
  ready.close()
  await expect(ready.wait({ signal, scope })).rejects.toMatchObject({ code: 'ERR_CLOSED' })
  expectHostUnused()
})

it('waits on a scope without a host subscription or timer', async () => {
  const ready = new AsyncSignal()
  const scope = createCancellationScope()
  const waits = [ready.wait({ scope }), ready.wait({ scope })]
  ready.set()
  await Promise.all(waits)
  expectHostUnused()
})

it.each(['set', 'close', 'dispose', 'interrupt'] as const)(
  'detaches from the signal before %s returns',
  async (ending) => {
    const ready = new AsyncSignal()
    const { signal } = new AbortController()
    const scope = createCancellationScope()
    const composed = new AbortController().signal
    host.compose.mockReturnValue(composed)
    const subscribe = vi.spyOn(composed, 'addEventListener')
    const unsubscribe = vi.spyOn(composed, 'removeEventListener')
    const waits = [ready.wait({ signal, scope }), ready.wait({ signal, scope })]
    expect(host.compose).toHaveBeenCalledExactlyOnceWith([signal])
    expect(subscribe).toHaveBeenCalledOnce()
    expect(unsubscribe).not.toHaveBeenCalled()
    const endings = {
      set: () => ready.set(),
      close: () => ready.close(),
      dispose: () => ready[Symbol.dispose](),
      interrupt: () => scope.cancel(),
    }
    endings[ending]()
    expect(unsubscribe).toHaveBeenCalledOnce()
    await Promise.allSettled(waits)
  },
)

it('detaches the other waits when a scope clock fails while setting', async () => {
  const clock = createVirtualClock()
  let reads = Infinity
  const time: TimeSource = {
    ...clock,
    schedule: (delay, callback) => clock.schedule(delay, callback),
    monotonicNow() {
      reads -= 1
      if (reads < 0) throw new Error('clock failed')
      return clock.monotonicNow()
    },
  }
  const scope = createCancellationScope({
    deadline: Deadline.after(Duration.seconds(1), time),
    time,
  })
  const composed = new AbortController().signal
  host.compose.mockReturnValue(composed)
  const unsubscribe = vi.spyOn(composed, 'removeEventListener')
  const ready = new AsyncSignal()
  const waits = [ready.wait({ scope }), ready.wait({ signal: new AbortController().signal })]
  // The first read checks the deadline before the set. The second would detach.
  reads = 1
  ready.set()
  expect(unsubscribe).toHaveBeenCalledOnce()
  await Promise.all(waits)
})
