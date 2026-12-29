import { describe, expect, it } from '@fixture/test-runner'
import {
  createCancellationScope,
  DeadlineExceededError,
  ScopeDisposedError,
} from '@resiliencejs/cancellation'
import { Deadline, type TimeSource } from '@resiliencejs/time'
import { lateClock, lateScope, second } from './late-clock.js'
import { microtasks } from './microtasks.js'
import { ClosedError, TaskGroup, withTaskGroup } from '../src/index.js'

/** The value a promise rejects with. */
function rejection(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => {
      throw new Error('Expected a rejection')
    },
    (reason: unknown) => reason,
  )
}

/** The failures an aggregate combines, in order. */
function combined(error: unknown): unknown[] {
  if (!(error instanceof AggregateError)) throw new Error('Expected an AggregateError')
  return error.errors
}

/** Rejects with the abort reason, like most work that supports a signal. */
function untilAborted(signal: AbortSignal): Promise<never> {
  return new Promise((_, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason))
  })
}

describe('failure modes', () => {
  it('cancels siblings on the first failure and combines independent failures in spawn order', async () => {
    const group = new TaskGroup()
    const cleanup = new Error('cleanup failed')
    const first = new Error('failed first')
    void group.spawn(async ({ signal }) => {
      await untilAborted(signal).catch(() => {})
      throw cleanup
    })
    void group.spawn(({ signal }) => untilAborted(signal))
    const failing = Promise.withResolvers<void>()
    const caught = group.spawn(() => failing.promise).catch((error: unknown) => error)
    failing.reject(first)
    expect(await caught).toBe(first)
    const error = await rejection(group.join())
    expect(combined(error)).toEqual([cleanup, first])
    expect(await rejection(group.join())).toBe(error)
  })

  it('lets siblings finish and combines every failure when collecting', async () => {
    const group = new TaskGroup({ failureMode: 'collect' })
    const slow = Promise.withResolvers<void>()
    const late = new Error('late')
    const early = new Error('early')
    void group.spawn(() => slow.promise)
    const signal = await group.spawn((context) => context.signal)
    await rejection(group.spawn(() => Promise.reject(early)))
    expect(signal.aborted).toBe(false)
    expect(await group.spawn(() => 'still open')).toBe('still open')
    slow.reject(late)
    expect(combined(await rejection(group.join()))).toEqual([late, early])
  })

  it('reports a failure shared by several children once', async () => {
    const group = new TaskGroup({ failureMode: 'collect' })
    const reason = new Error('shared')
    const source = group.spawn(() => Promise.reject(reason))
    void group.spawn(() => source)
    expect(await rejection(group.join())).toBe(reason)
  })

  it('rejects an unknown failure mode', () => {
    // @ts-expect-error only the documented modes are accepted
    expect(() => new TaskGroup({ failureMode: 'ignore' })).toThrow(TypeError)
  })
})

describe('cancellation', () => {
  it('prefers an independent failure during cancellation to the reason', async () => {
    const group = new TaskGroup()
    const failure = new Error('rollback failed')
    void group.spawn(async ({ signal }) => {
      await untilAborted(signal).catch(() => {})
      throw failure
    })
    group.cancel('stop')
    expect(await rejection(group.join())).toBe(failure)
  })

  it.each(['reason', 'AbortError', 'late spawn'] as const)(
    'reports the original reason when a child only passes on cancellation as a %s',
    async (form) => {
      const external = new AbortController()
      const group = new TaskGroup({ signal: external.signal })
      const reason = new Error('stop')
      const child = group.spawn(async ({ signal }) => {
        await untilAborted(signal).catch(() => {})
        if (form === 'late spawn') await group.spawn(() => 'late')
        if (form === 'reason') throw signal.reason
        // Node.js wraps the abort reason like this.
        const error = new Error('The operation was aborted', { cause: signal.reason })
        error.name = 'AbortError'
        throw error
      })
      external.abort(reason)
      if (form === 'late spawn') expect(ClosedError.is(await rejection(child))).toBe(true)
      expect(await rejection(group.join())).toBe(reason)
    },
  )

  it.each(['nested disposal', 'Promise.any'] as const)(
    'excludes several rejections that %s combined if each only passes on cancellation',
    async (form) => {
      const group = new TaskGroup()
      const failure = new Error('failed')
      void group.spawn(async ({ signal }) => {
        if (form === 'Promise.any') {
          await Promise.any([untilAborted(signal), untilAborted(signal)])
          return
        }
        await using inner = new TaskGroup({ signal })
        void inner.spawn((context) => untilAborted(context.signal))
        await untilAborted(signal)
      })
      void group.spawn(() => Promise.reject(failure))
      expect(await rejection(group.join())).toBe(failure)
    },
  )

  it('excludes a refused spawn combined with the cancellation', async () => {
    const group = new TaskGroup()
    void group.spawn(({ signal }) =>
      Promise.any([
        untilAborted(signal),
        untilAborted(signal).catch(() => group.spawn(() => 'late')),
      ]),
    )
    group.cancel('stop')
    expect(await rejection(group.join())).toBe('stop')
  })

  it('keeps a combined cancellation that has a cause of its own', async () => {
    const group = new TaskGroup()
    const failure = new AggregateError(['stop'], 'failed', { cause: new Error('disk full') })
    void group.spawn(({ signal }) => untilAborted(signal).catch(() => Promise.reject(failure)))
    group.cancel('stop')
    expect(await rejection(group.join())).toBe(failure)
  })

  it('finishes even if inspecting an error throws', async () => {
    const { proxy, revoke } = Proxy.revocable(new Error('hidden'), {})
    revoke()
    const gate = Promise.withResolvers<void>()
    const group = new TaskGroup()
    void group.spawn(() => gate.promise)
    group.cancel('stop')
    gate.reject(proxy)
    // Matchers and promises would inspect the proxy.
    const isProxy = (reason: unknown): boolean => reason === proxy
    expect(await group.join().then(() => false, isProxy)).toBe(true)

    // The child ignores its signal, because Workers cannot abort one with such a reason.
    const work = Promise.withResolvers<void>()
    let settled = false
    const result = withTaskGroup((scope) => {
      void scope.spawn(() => work.promise)
      throw proxy
    }).then(
      () => false,
      (reason: unknown) => {
        settled = true
        return isProxy(reason)
      },
    )
    await microtasks(20)
    expect(settled).toBe(false)
    work.resolve()
    expect(await result).toBe(true)
  })

  it('keeps an independent failure combined with a cancellation', async () => {
    const group = new TaskGroup()
    const cleanup = new Error('cleanup failed')
    void group.spawn(({ signal }) =>
      Promise.any([
        untilAborted(signal),
        untilAborted(signal).catch(() => Promise.reject(cleanup)),
      ]),
    )
    group.cancel('stop')
    expect(combined(await rejection(group.join()))).toEqual(['stop', cleanup])
  })

  it('keeps the closure of another primitive as a failure', async () => {
    const group = new TaskGroup()
    const closed = new ClosedError()
    void group.spawn(async ({ signal }) => {
      await untilAborted(signal).catch(() => {})
      throw closed
    })
    group.cancel('stop')
    expect(await rejection(group.join())).toBe(closed)
  })
})

describe('a failing callback', () => {
  it('cancels and drains its children before rejecting with its own error', async () => {
    const failure = new Error('callback failed')
    const gate = Promise.withResolvers<void>()
    const events: unknown[] = []
    const result = withTaskGroup(
      (group) => {
        void group.spawn(async ({ signal }) => {
          signal.addEventListener('abort', () => events.push(signal.reason))
          await gate.promise
          events.push('drained')
          signal.throwIfAborted()
        })
        throw failure
      },
      { failureMode: 'collect' },
    )
    const settled = rejection(result).then((error) => events.push(error))
    expect(events).toEqual([failure])
    gate.resolve()
    await settled
    expect(events).toEqual([failure, 'drained', failure])
  })

  it('combines its error with an independent child failure', async () => {
    const callback = new Error('callback failed')
    const cleanup = new Error('cleanup failed')
    const result = withTaskGroup((group) => {
      void group.spawn(async ({ signal }) => {
        await untilAborted(signal).catch(() => {})
        throw cleanup
      })
      throw callback
    })
    expect(combined(await rejection(result))).toEqual([callback, cleanup])
  })

  it('counts a child failure once if awaiting that child ended it', async () => {
    const first = new Error('first')
    const awaited = new Error('awaited')
    const result = withTaskGroup(
      async (group) => {
        void group.spawn(() => Promise.reject(first))
        await group.spawn(() => Promise.reject(awaited))
      },
      { failureMode: 'collect' },
    )
    expect(combined(await rejection(result))).toEqual([first, awaited])
  })

  it('does not repeat child failures that it combined', async () => {
    const failures = [new Error('first'), new Error('second')]
    const result = withTaskGroup((group) =>
      Promise.any(failures.map((failure) => group.spawn(() => Promise.reject(failure)))),
    )
    expect(combined(await rejection(result))).toEqual(failures)
  })

  it('does not repeat child failures that it combined with cancellations', async () => {
    const first = new Error('first')
    const cleanup = new Error('cleanup failed')
    const result = withTaskGroup((group) =>
      Promise.any([
        group.spawn(() => Promise.reject(first)),
        group.spawn(async ({ signal }) => {
          await untilAborted(signal).catch(() => {})
          const error = new Error('The operation was aborted', { cause: signal.reason })
          error.name = 'AbortError'
          throw error
        }),
        group.spawn(async ({ signal }) => {
          await untilAborted(signal).catch(() => {})
          throw cleanup
        }),
      ]),
    )
    expect(combined(await rejection(result))).toEqual([first, cleanup])
  })

  it('reports the child failure that stopped it from spawning more', async () => {
    const failure = new Error('failed')
    const result = withTaskGroup(async (group) => {
      await rejection(group.spawn(() => Promise.reject(failure)))
      void group.spawn(() => 'late')
    })
    expect(await rejection(result)).toBe(failure)
  })

  it('can replace a failure that it received from a join', async () => {
    const replacement = new Error('replacement')
    const result = withTaskGroup(async (group) => {
      void group.spawn(() => Promise.reject(new Error('failed')))
      await rejection(group.join())
      throw replacement
    })
    expect(await rejection(result)).toBe(replacement)
  })

  it('keeps a child failure that a pending join has yet to report', async () => {
    const callback = new Error('callback failed')
    const cleanup = new Error('cleanup failed')
    const result = withTaskGroup((group) => {
      void group.spawn(async ({ signal }) => {
        await untilAborted(signal).catch(() => {})
        throw cleanup
      })
      group.join().catch(() => {})
      throw callback
    })
    expect(combined(await rejection(result))).toEqual([callback, cleanup])
  })

  it('leaves nothing for a later disposal to report', async () => {
    const failure = new Error('failed')
    const { promise: escaped, resolve: escape } = Promise.withResolvers<TaskGroup>()
    const result = withTaskGroup(async (group) => {
      escape(group)
      await group.spawn(() => Promise.reject(failure))
    })
    expect(await rejection(result)).toBe(failure)
    await (await escaped)[Symbol.asyncDispose]()
  })
})

describe('disposal', () => {
  it('cancels, drains and succeeds, however often it is repeated', async () => {
    const group = new TaskGroup()
    const gate = Promise.withResolvers<void>()
    const events: string[] = []
    void group.spawn(async ({ signal }) => {
      signal.addEventListener('abort', () => events.push('cancelled'))
      await gate.promise
      events.push('drained')
      signal.throwIfAborted()
    })
    const disposals = [group[Symbol.asyncDispose](), group[Symbol.asyncDispose]()].map((disposal) =>
      disposal.then(() => events.push('disposed')),
    )
    expect(() => group.spawn(() => 'late')).toThrow(ClosedError)
    await microtasks(5)
    expect(events).toEqual(['cancelled'])
    gate.resolve()
    await Promise.all(disposals)
    await group[Symbol.asyncDispose]()
    expect(events).toEqual(['cancelled', 'drained', 'disposed', 'disposed'])
    // A join would otherwise claim that the cancelled child finished its work.
    expect(ScopeDisposedError.is(await rejection(group.join()))).toBe(true)
  })

  it('signals work that first reads its context after disposal', async () => {
    const group = new TaskGroup()
    const gate = Promise.withResolvers<void>()
    const aborted = group.spawn(async (context) => {
      await gate.promise
      return context.signal.aborted
    })
    const disposal = group[Symbol.asyncDispose]()
    gate.resolve()
    expect(await aborted).toBe(true)
    await disposal
  })

  it('leaves the join of a finished group successful', async () => {
    const group = new TaskGroup()
    await group.spawn(() => 'done')
    await group[Symbol.asyncDispose]()
    await group.join()
  })

  it.each(['never joined', 'interrupted join'] as const)(
    'reports an undelivered failure once: %s',
    async (history) => {
      const group = new TaskGroup()
      const failure = new Error('failed')
      const gate = Promise.withResolvers<void>()
      const child = group.spawn(() => gate.promise)
      if (history === 'interrupted join') {
        expect(await rejection(group.join({ signal: AbortSignal.abort('left') }))).toBe('left')
      }
      gate.reject(failure)
      await rejection(child)
      const disposals = [group[Symbol.asyncDispose](), group[Symbol.asyncDispose]()] as const
      expect(await rejection(disposals[0])).toBe(failure)
      await disposals[1]
      await group[Symbol.asyncDispose]()
      expect(await rejection(group.join())).toBe(failure)
    },
  )

  it('stays silent about a failure that a join delivered', async () => {
    const group = new TaskGroup()
    const failure = new Error('failed')
    void group.spawn(() => Promise.reject(failure))
    const joined = rejection(group.join())
    await group[Symbol.asyncDispose]()
    expect(await joined).toBe(failure)
    await group[Symbol.asyncDispose]()
  })

  it('reports a child that fails while it is being cancelled', async () => {
    const group = new TaskGroup()
    const failure = new Error('cleanup failed')
    void group.spawn(async ({ signal }) => {
      await untilAborted(signal).catch(() => {})
      throw failure
    })
    expect(await rejection(group[Symbol.asyncDispose]())).toBe(failure)
  })

  it('cancels and drains even if the deadline clock fails', async () => {
    const { time: working } = lateClock()
    let failing = false
    const time: TimeSource = {
      ...working,
      monotonicNow() {
        if (failing) throw new Error('clock failed')
        return working.monotonicNow()
      },
    }
    const scope = createCancellationScope({ deadline: Deadline.after(second, time), time })
    const group = new TaskGroup({ scope })
    void group.spawn(({ signal }) => untilAborted(signal))
    failing = true
    await group[Symbol.asyncDispose]()
    scope.dispose()
  })

  it.each(['cancel', 'parent disposal', 'deadline'] as const)(
    'reports an earlier cancellation by %s',
    async (source) => {
      const { scope, expire } = lateScope()
      const group = new TaskGroup({ scope })
      const gate = Promise.withResolvers<void>()
      void group.spawn(() => gate.promise)
      if (source === 'cancel') group.cancel('stop')
      if (source === 'parent disposal') scope.dispose()
      if (source === 'deadline') expire()
      const disposal = rejection(group[Symbol.asyncDispose]())
      gate.resolve()
      const reason = await disposal
      if (source === 'cancel') expect(reason).toBe('stop')
      if (source === 'parent disposal') expect(ScopeDisposedError.is(reason)).toBe(true)
      if (source === 'deadline') expect(DeadlineExceededError.is(reason)).toBe(true)
      scope.dispose()
    },
  )
})
