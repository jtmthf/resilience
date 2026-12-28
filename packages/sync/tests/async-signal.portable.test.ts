import { describe, expect, it } from '@fixture/test-runner'
import { AsyncSignal, ClosedError } from '../src/index.js'

/** Records how a wait ends without leaving its rejection unhandled. */
function track(wait: Promise<void>): {
  readonly outcome: () => string
  readonly reason: () => unknown
} {
  let outcome = 'pending'
  let reason: unknown
  void wait.then(
    () => {
      outcome = 'ready'
    },
    (error: unknown) => {
      outcome = 'rejected'
      reason = error
    },
  )
  return { outcome: () => outcome, reason: () => reason }
}

const flush = async () => {
  for (let turn = 0; turn < 5; turn += 1) await Promise.resolve()
}

describe('AsyncSignal', () => {
  it('wakes every waiter in arrival order and lets later waits through until reset', async () => {
    const ready = new AsyncSignal()
    const woken: string[] = []
    const waits = ['first', 'second', 'third'].map(async (name) => {
      await ready.wait()
      woken.push(name)
    })
    await flush()
    expect(woken).toEqual([])
    ready.set()
    await Promise.all(waits)
    expect(woken).toEqual(['first', 'second', 'third'])
    await ready.wait()

    ready.reset()
    const later = track(ready.wait())
    await flush()
    expect(later.outcome()).toBe('pending')
    ready.set()
    await flush()
    expect(later.outcome()).toBe('ready')
  })

  it('wakes current waiters even when reset immediately', async () => {
    const ready = new AsyncSignal()
    const wait = ready.wait()
    ready.set()
    ready.reset()
    await wait
  })

  it('coalesces repeated sets, so one reset clears them all', async () => {
    const ready = new AsyncSignal()
    ready.set()
    ready.set()
    ready.reset()
    const wait = track(ready.wait())
    await flush()
    expect(wait.outcome()).toBe('pending')
  })

  it('rejects pending and future waits once closed, even if it was set', async () => {
    const ready = new AsyncSignal()
    const pending = track(ready.wait())
    ready.close()
    await flush()
    expect(ClosedError.is(pending.reason())).toBe(true)
    expect(pending.reason()).toMatchObject({ name: 'ClosedError', code: 'ERR_CLOSED' })

    const opened = new AsyncSignal()
    opened.set()
    opened.close()
    await expect(opened.wait()).rejects.toBeInstanceOf(ClosedError)
  })

  it('stays closed after set, reset and repeated disposal', async () => {
    const ready = new AsyncSignal()
    ready[Symbol.dispose]()
    ready[Symbol.dispose]()
    ready.close()
    ready.set()
    ready.reset()
    ready.set()
    await expect(ready.wait()).rejects.toBeInstanceOf(ClosedError)
  })

  it('keeps a wake that came before closing', async () => {
    const ready = new AsyncSignal()
    const wait = ready.wait()
    ready.set()
    ready.close()
    await wait
  })
})
