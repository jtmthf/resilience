import { describe, expect, it } from '@fixture/test-runner'
import { AsyncSignal, ClosedError } from '../src/index.js'

type Outcome =
  | { readonly kind: 'pending' }
  | { readonly kind: 'ready' }
  | { readonly kind: 'rejected'; readonly reason: unknown }

/** Reads how far a wait has got without leaving its rejection unhandled. */
function track(wait: Promise<void>): () => Outcome {
  let outcome: Outcome = { kind: 'pending' }
  void wait.then(
    () => {
      outcome = { kind: 'ready' }
    },
    (reason: unknown) => {
      outcome = { kind: 'rejected', reason }
    },
  )
  return () => outcome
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
    expect(later()).toEqual({ kind: 'pending' })
    ready.set()
    await flush()
    expect(later()).toEqual({ kind: 'ready' })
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
    expect(wait()).toEqual({ kind: 'pending' })
  })

  it('rejects pending and future waits once closed, even if it was set', async () => {
    const ready = new AsyncSignal()
    const pending = track(ready.wait())
    ready.close()
    await flush()
    expect(pending()).toMatchObject({
      kind: 'rejected',
      reason: { name: 'ClosedError', code: 'ERR_CLOSED' },
    })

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
