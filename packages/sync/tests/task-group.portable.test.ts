import { expect, it } from '@fixture/test-runner'
import { createCancellationScope, DeadlineExceededError } from '@resiliencejs/cancellation'
import { Deadline, type TimeSource } from '@resiliencejs/time'
import { lateClock, lateScope, second } from './late-clock.js'
import { ClosedError, TaskGroup, withTaskGroup } from '../src/index.js'
import { microtasks } from './microtasks.js'
import { overdueCallers } from './overdue-callers.js'

it('registers before immediate invocation, even when the child closes membership', async () => {
  const group = new TaskGroup()
  const gate = Promise.withResolvers<number>()
  let reentrant: Promise<void> | undefined
  const events: string[] = []
  const child = group.spawn(() => {
    events.push('started')
    reentrant = group.join().then(() => {
      events.push('joined')
    })
    return gate.promise
  })
  expect(events).toEqual(['started'])
  expect(child).toBeInstanceOf(Promise)
  expect(() => group.spawn(() => events.push('late'))).toThrow(ClosedError)
  await microtasks(5)
  expect(events).toEqual(['started'])
  gate.resolve(42)
  expect(await child).toBe(42)
  await Promise.all([reentrant, group.join()])
  expect(events).toEqual(['started', 'joined'])
})

it('interrupts one join without abandoning a nested child', async () => {
  const group = new TaskGroup()
  const gate = Promise.withResolvers<void>()
  const controller = new AbortController()
  await group.spawn(() => {
    void group.spawn(() => gate.promise)
  })
  const first = group.join({ signal: controller.signal })
  controller.abort('left')
  await expect(first).rejects.toBe('left')
  let joined = false
  const next = group.join().then(() => {
    joined = true
  })
  await microtasks(5)
  expect(joined).toBe(false)
  gate.resolve()
  await next
  expect(joined).toBe(true)
})

it('closes before signalling and waits for work that ignores cancellation', async () => {
  const { scope } = lateScope()
  const group = new TaskGroup({ scope })
  const gate = Promise.withResolvers<void>()
  const events: unknown[] = []
  const child = group.spawn(({ deadline, signal }) => {
    events.push(deadline)
    signal.addEventListener('abort', () => {
      events.push(signal.reason)
      try {
        void group.spawn(() => events.push('late'))
      } catch (error) {
        events.push(ClosedError.is(error))
      }
    })
    return gate.promise
  })
  const reason = new Error('stop')
  group.cancel(reason)
  expect(events).toEqual([scope.deadline, reason, true])
  const joined = group.join().catch((error: unknown) => events.push(error))
  await microtasks(5)
  expect(events).toHaveLength(3)
  gate.resolve()
  await child
  await joined
  expect(events[3]).toBe(reason)
  await expect(group.join()).rejects.toBe(reason)
  scope.dispose()
})

it('holds the callback result through nested group quiescence', async () => {
  const gate = Promise.withResolvers<void>()
  const events: string[] = []
  const result = withTaskGroup((outer) => {
    void outer.spawn(() =>
      withTaskGroup((inner) => {
        void inner.spawn(async () => {
          await gate.promise
          events.push('child')
        })
      }),
    )
    return 'parent'
  }).then((value) => events.push(value))
  await microtasks(10)
  expect(events).toEqual([])
  gate.resolve()
  await result
  expect(events).toEqual(['child', 'parent'])
})

it('enforces an overdue scope on a join without cancelling the group', async () => {
  const { scope, expire } = lateScope()
  const group = new TaskGroup()
  const gate = Promise.withResolvers<void>()
  void group.spawn(() => gate.promise)
  const wait = group.join({ scope })
  expire()
  gate.resolve()
  await expect(wait).rejects.toBe(scope.cancellation?.reason)
  await group.join()
  scope.dispose()
})

it('interrupts overdue joiners without nesting when their listeners join again', async () => {
  const group = new TaskGroup()
  const gate = Promise.withResolvers<void>()
  void group.spawn(() => gate.promise)
  const callers = overdueCallers(
    (options) => group.join(options),
    () => {
      // A join made while the group drains ends the drain again, which used to nest.
      void group.join({ signal: new AbortController().signal })
    },
  )
  callers.expire()
  gate.resolve()
  // A drain that nested once per joiner would overflow the stack in a longer queue.
  await microtasks(10)
  expect(callers.depth()).toBe(1)
  expect(callers.outcomes().every((reason) => DeadlineExceededError.is(reason))).toBe(true)
  await group.join()
})

it('preserves a synchronous throw through the child and repeated joins', async () => {
  const group = new TaskGroup()
  const reason = new Error('failed')
  const child = group.spawn(() => {
    throw reason
  })
  await expect(child).rejects.toBe(reason)
  await expect(group.join()).rejects.toBe(reason)
  await expect(group.join()).rejects.toBe(reason)
})

it.each(['cancel', 'join', 'external'] as const)(
  'ends the child signal and delivers a clock failure during %s to every join',
  async (action) => {
    const { time: working } = lateClock()
    const failure = new Error('clock failed')
    let failing = false
    const time: TimeSource = {
      ...working,
      monotonicNow() {
        if (failing) throw failure
        return working.monotonicNow()
      },
    }
    const scope = createCancellationScope({ deadline: Deadline.after(second, time), time })
    const external = new AbortController()
    external.signal.addEventListener('abort', () => group.cancel('later'))
    const group = new TaskGroup({ scope, signal: external.signal })
    const gate = Promise.withResolvers<void>()
    const signal = await group.spawn((context) => context.signal)
    void group.spawn(() => gate.promise)
    const pending = group.join()
    failing = true
    if (action === 'external') {
      external.abort('first')
      expect(signal.reason).toBe('first')
    }
    if (action === 'cancel') {
      group.cancel('stop')
      expect(signal.aborted).toBe(true)
      expect(signal.reason).toBe('stop')
    }
    gate.resolve()
    await expect(pending).rejects.toBe(failure)
    expect(signal.aborted).toBe(true)
    failing = false
    await expect(group.join()).rejects.toBe(failure)
    scope.dispose()
  },
)
