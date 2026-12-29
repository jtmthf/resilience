import { expect, it } from '@fixture/test-runner'
import { start, type ExecutionContext } from '@resiliencejs/execution'
import {
  createCancellationScope,
  DeadlineExceededError,
  ScopeDisposedError,
} from '@resiliencejs/cancellation'
import { Deadline } from '@resiliencejs/time'
import { createVirtualClock } from '@resiliencejs/time/testing'
import { second } from './late-clock.js'
import { microtasks } from './microtasks.js'
import { outcomeOf } from './outcome-of.js'
import { ClosedError, TaskGroup, withTaskGroup, type TrackableHandle } from '../src/index.js'

it('delivers the value of an operation before the work that outlives it finishes', async () => {
  const group = new TaskGroup()
  const cleanup = Promise.withResolvers<void>()
  const child = group.track(() =>
    start((context) => {
      context.defer(() => cleanup.promise)
      return 42
    }),
  )
  expect(await child).toBe(42)
  let joined = false
  const join = group.join().then(() => {
    joined = true
  })
  await microtasks(20)
  expect(joined).toBe(false)
  cleanup.resolve()
  await join
})

it('forwards its cancellation to live operations and ignores the outcome that causes', async () => {
  const group = new TaskGroup()
  const gate = Promise.withResolvers<void>()
  const reasons: unknown[] = []
  const child = group.track(() =>
    start(({ signal }) => {
      signal.addEventListener('abort', () => reasons.push(signal.reason))
      return gate.promise
    }),
  )
  group.cancel('stop')
  expect(reasons).toEqual(['stop'])
  // The operation settles at once, although its work ignores the request.
  expect(await outcomeOf(child)).toBe('stop')
  let joined = false
  const join = outcomeOf(group.join()).then((outcome) => {
    joined = true
    return outcome
  })
  await microtasks(20)
  expect(joined).toBe(false)
  gate.resolve()
  expect(await join).toBe('stop')
})

it('reports a timeout at once but waits for the attached attempt that ignored it', async () => {
  const time = createVirtualClock()
  const query = Promise.withResolvers<string>()
  const events: unknown[] = []
  let parent: ExecutionContext | undefined
  const handle = start(
    (context) => {
      parent = context
      context.defer(() => {
        events.push('parent cleanup')
      })
      return withTaskGroup((group) => {
        void group
          .spawn(async ({ signal }) => {
            await new Promise((resolve) => {
              signal.addEventListener('abort', resolve)
            })
            events.push('sibling stopped')
            signal.throwIfAborted()
          })
          .catch(() => {})
        const child = group.track(() =>
          start(
            async (attempt) => {
              attempt.defer(() => {
                events.push('child cleanup')
              })
              events.push(await query.promise)
            },
            { parent: context, deadline: Deadline.after(second, time) },
          ),
        )
        void outcomeOf(child).then((error) => events.push(error))
        return child
      }).finally(() => events.push('joined'))
    },
    { runtime: { time } },
  )
  expect(handle.outstandingWork).toBe(2)
  time.advanceBy(second)
  await microtasks(20)
  const timeout = events.find((event) => DeadlineExceededError.is(event))
  expect(events).toHaveLength(2)
  expect(new Set(events)).toEqual(new Set([timeout, 'sibling stopped']))
  // The parent operation is still running, and so is the attempt that its child gave up on.
  expect(parent?.signal.aborted).toBe(false)
  expect(handle.outstandingWork).toBe(2)

  query.resolve('late row')
  const outcome = await handle.outcome
  expect(outcome.kind === 'failure' && outcome.error).toBe(timeout)
  await handle.quiescence
  expect(events.slice(2)).toEqual(['late row', 'child cleanup', 'joined', 'parent cleanup'])
  expect(handle.outstandingWork).toBe(0)
})

it('never starts an operation in a closed group', async () => {
  let starts = 0
  const begin = () => {
    starts++
    return start(() => 'late')
  }
  const joined = new TaskGroup()
  await joined.join()
  expect(() => joined.track(begin)).toThrow(ClosedError)
  const cancelled = new TaskGroup({ signal: AbortSignal.abort('stop') })
  expect(() => cancelled.track(begin)).toThrow(ClosedError)
  expect(starts).toBe(0)
})

it('treats a factory that throws as a failed child', async () => {
  const group = new TaskGroup()
  const reason = new Error('invalid options')
  const sibling = group.track(() => start(() => new Promise<never>(() => {})))
  const child = group.track((): TrackableHandle<string> => {
    // The child is registered already, so a join from here has to wait for it.
    group.join().catch(() => {})
    throw reason
  })
  expect(await outcomeOf(child)).toBe(reason)
  expect(await outcomeOf(sibling)).toBe(reason)
})

it('rejects a promise for a handle, whose work it could not follow', async () => {
  const group = new TaskGroup()
  // @ts-expect-error the factory must return its handle synchronously
  const child = group.track(async () => Promise.resolve(start(() => 1)))
  expect(await outcomeOf(child)).toBeInstanceOf(TypeError)
  expect(await outcomeOf(group.join())).toBeInstanceOf(TypeError)
})

it('cancels an operation that starts while the group is being cancelled', async () => {
  const group = new TaskGroup()
  const child = group.track(() => {
    group.cancel('stop')
    return start(({ signal }) => signal.aborted)
  })
  expect(await outcomeOf(child)).toBe('stop')
  expect(await outcomeOf(group.join())).toBe('stop')
})

it.each(['signal', 'scope', 'sibling', 'disposal'] as const)(
  'forwards a cancellation that came from a %s',
  async (origin) => {
    const controller = new AbortController()
    const scope = createCancellationScope()
    const group = new TaskGroup({ signal: controller.signal, scope })
    const failure = new Error('failed')
    const child = group.track(() => start(() => new Promise<never>(() => {})))
    if (origin === 'signal') controller.abort(failure)
    if (origin === 'scope') scope.cancel(failure)
    if (origin === 'sibling') group.spawn(() => Promise.reject(failure)).catch(() => {})
    if (origin === 'disposal') void group[Symbol.asyncDispose]()
    const reason = await outcomeOf(child)
    if (origin === 'disposal') expect(ScopeDisposedError.is(reason)).toBe(true)
    else expect(reason).toBe(failure)
  },
)

it('lets siblings of an unsuccessful operation finish in collect mode', async () => {
  const group = new TaskGroup({ failureMode: 'collect' })
  const failures = [new Error('first'), new Error('second')]
  const gate = Promise.withResolvers<void>()
  void group.track(() => start(() => gate.promise.then(() => Promise.reject(failures[0]))))
  const sibling = group.track(() => start(() => gate.promise.then(() => 'done')))
  await outcomeOf(group.track(() => start(() => Promise.reject(failures[1]))))
  gate.resolve()
  expect(await sibling).toBe('done')
  const error = await outcomeOf(group.join())
  if (!(error instanceof AggregateError)) throw new Error('Expected an AggregateError')
  expect(error.errors).toEqual(failures)
})

/** A handle that ends when told to. */
function manualHandle(cancel: () => void = () => {}) {
  const outcome = Promise.withResolvers<{ kind: 'success'; value: string }>()
  const quiescence = Promise.withResolvers<void>()
  return {
    handle: { cancel, outcome: outcome.promise, quiescence: quiescence.promise },
    outcome,
    quiescence,
  }
}

it('waits for the outcome of a handle that reaches quiescence first', async () => {
  const group = new TaskGroup()
  const { handle, outcome, quiescence } = manualHandle()
  const child = group.track(() => handle)
  quiescence.resolve()
  let joined = false
  const join = group.join().then(() => {
    joined = true
  })
  await microtasks(20)
  expect(joined).toBe(false)
  outcome.resolve({ kind: 'success', value: 'done' })
  expect(await child).toBe('done')
  await join
})

it('reports a handle that breaks while it is cancelled or followed', async () => {
  const group = new TaskGroup()
  const [unstoppable, lost] = [new Error('cannot cancel'), new Error('lost track')]
  const first = manualHandle(() => {
    throw unstoppable
  })
  const other = manualHandle()
  let cancelled = false
  void group.track(() => first.handle)
  void group.track(() => ({
    ...other.handle,
    cancel() {
      cancelled = true
    },
  }))
  group.cancel('stop')
  expect(cancelled).toBe(true)
  for (const { outcome } of [first, other]) outcome.resolve({ kind: 'success', value: 'done' })
  first.quiescence.resolve()
  other.quiescence.reject(lost)
  const error = await outcomeOf(group.join())
  if (!(error instanceof AggregateError)) throw new Error('Expected an AggregateError')
  expect(error.errors).toEqual([unstoppable, lost])
})

it('fails a child once if its handle cannot be followed', async () => {
  const group = new TaskGroup()
  const reason = new Error('no quiescence')
  // Observed here, so the host reports a rejection only if the group derives another promise.
  const outcome = Promise.reject(new Error('unobserved'))
  outcome.catch(() => {})
  const child = group.track(() => ({
    cancel() {},
    outcome,
    get quiescence(): Promise<void> {
      throw reason
    },
  }))
  expect(await outcomeOf(child)).toBe(reason)
  expect(await outcomeOf(group.join())).toBe(reason)
})
