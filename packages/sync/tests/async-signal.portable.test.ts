import { describe, expect, it } from '@fixture/test-runner'
import { AsyncSignal, ClosedError } from '../src/index.js'
import { lateScope } from './late-clock.js'
import { expectOverdueCallersWithoutNesting } from './overdue-callers.js'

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

  it('interrupts overdue callers without nesting when their listeners close it too', async () => {
    const ready = new AsyncSignal()
    await expectOverdueCallersWithoutNesting(
      (options) => ready.wait(options),
      () => ready.close(),
    )
  })

  it('interrupts overdue callers without nesting when their listeners set it', async () => {
    const ready = new AsyncSignal()
    await expectOverdueCallersWithoutNesting(
      (options) => ready.wait(options),
      () => ready.set(),
    )
    // Every waiter left, so the set stays remembered for the next one.
    await ready.wait()
  })

  it('serves a set that an earlier listener requested before a later one closes', async () => {
    const ready = new AsyncSignal({ autoReset: true })
    const [early, late] = [lateScope(), lateScope()]
    const waits = [
      track(ready.wait({ scope: early.scope })),
      track(ready.wait()),
      track(ready.wait({ scope: late.scope })),
    ]
    early.scope.signal.addEventListener('abort', () => ready.set())
    late.scope.signal.addEventListener('abort', () => ready.close())
    early.expire()
    late.expire()
    ready.close()
    await flush()
    const [overdue, middle, closing] = waits.map((outcome) => outcome())
    expect(overdue).toMatchObject({ kind: 'rejected', reason: { name: 'DeadlineExceededError' } })
    expect(middle).toEqual({ kind: 'ready' })
    expect(closing).toMatchObject({ kind: 'rejected', reason: { name: 'DeadlineExceededError' } })
  })

  it.each([false, true])(
    'stays closed when a listener sets and then closes it during a set (autoReset: %s)',
    async (autoReset) => {
      const ready = new AsyncSignal({ autoReset })
      const { scope, expire } = lateScope()
      scope.signal.addEventListener('abort', () => {
        ready.set()
        ready.close()
      })
      const overdue = track(ready.wait({ scope }))
      const next = track(ready.wait())
      expire()
      ready.set()
      const later = track(ready.wait())
      await flush()
      expect(overdue()).toMatchObject({ reason: { name: 'DeadlineExceededError' } })
      expect(next()).toEqual({ kind: 'ready' })
      expect(later()).toMatchObject({ reason: { name: 'ClosedError' } })
    },
  )
})

describe('AsyncSignal with automatic reset', () => {
  it('wakes one waiter per set in arrival order', async () => {
    const ready = new AsyncSignal({ autoReset: true })
    const waits = [track(ready.wait()), track(ready.wait()), track(ready.wait())]
    const progress: string[][] = []
    for (let sets = 0; sets < 3; sets += 1) {
      ready.set()
      await flush()
      progress.push(waits.map((outcome) => outcome().kind))
    }
    expect(progress).toEqual([
      ['ready', 'pending', 'pending'],
      ['ready', 'ready', 'pending'],
      ['ready', 'ready', 'ready'],
    ])
  })

  it.each([1, 3])('remembers %i sets as one indication for the next wait', async (sets) => {
    const ready = new AsyncSignal({ autoReset: true })
    for (let set = 0; set < sets; set += 1) ready.set()
    const waits = [track(ready.wait()), track(ready.wait())]
    await flush()
    expect(waits.map((outcome) => outcome().kind)).toEqual(['ready', 'pending'])
  })

  it('forgets a remembered indication on reset but keeps a wake', async () => {
    const ready = new AsyncSignal({ autoReset: true })
    const woken = track(ready.wait())
    ready.set()
    ready.set()
    ready.reset()
    const later = track(ready.wait())
    await flush()
    expect(woken()).toEqual({ kind: 'ready' })
    expect(later()).toEqual({ kind: 'pending' })
  })

  it('interrupts overdue callers without nesting when their listeners set it', async () => {
    const ready = new AsyncSignal({ autoReset: true })
    await expectOverdueCallersWithoutNesting(
      (options) => ready.wait(options),
      () => ready.set(),
    )
    // Every waiter left, so the set stays remembered for the next one.
    await ready.wait()
  })

  it('discards a remembered indication on closing but keeps a wake', async () => {
    const ready = new AsyncSignal({ autoReset: true })
    const waits = [track(ready.wait()), track(ready.wait())]
    ready.set()
    ready.close()
    ready.set()
    await flush()
    expect(waits.map((outcome) => outcome())).toMatchObject([
      { kind: 'ready' },
      { kind: 'rejected', reason: { code: 'ERR_CLOSED' } },
    ])
    const remembered = new AsyncSignal({ autoReset: true })
    remembered.set()
    remembered.close()
    await expect(remembered.wait()).rejects.toBeInstanceOf(ClosedError)
  })

  it('rejects an autoReset option that is not a boolean', () => {
    const autoReset = 'yes' as unknown as boolean
    expect(() => new AsyncSignal({ autoReset })).toThrow(TypeError)
    expect(new AsyncSignal({ autoReset: undefined })).toBeInstanceOf(AsyncSignal)
  })
})
