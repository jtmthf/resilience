import { describe, expect, it } from '@fixture/test-runner'
import { Deadline, Duration } from '@resilience/time'
import { createVirtualClock } from '@resilience/time/testing'
import {
  compose,
  definePolicy,
  idempotent,
  type AttemptContext,
  type ExecutionContext,
  type PolicyContext,
} from '../src/index.js'
import { defineReaction, isInterrupted, signalIfInterruptible } from '../src/internal.js'
import { createRecordingObserver } from '../src/testing.js'

/** Runs `inspect` inside a policy, which can then continue. */
function inspecting(inspect: (context: PolicyContext) => void) {
  return definePolicy({
    name: 'inspecting',
    wrap(context, next) {
      inspect(context)
      return next()
    },
  })
}

describe('isInterrupted', () => {
  it('notices a cancellation', async () => {
    const seen: boolean[] = []
    const controller = new AbortController()
    const policy = inspecting((context) => {
      seen.push(isInterrupted(context))
      controller.abort()
      seen.push(isInterrupted(context))
    })
    await compose(policy).executeOutcome(() => 'value', { signal: controller.signal })
    expect(seen).toEqual([false, true])
  })

  it('notices an expired deadline before its timer fires', async () => {
    const time = createVirtualClock()
    const deadline = Deadline.after(Duration.seconds(1), time)
    const seen: boolean[] = []
    const policy = inspecting((context) => {
      seen.push(isInterrupted(context))
      // The advance reaches the target before it delivers the timers due there.
      time.schedule(Duration.seconds(1), () => seen.push(isInterrupted(context)))
      time.advanceBy(Duration.seconds(1))
    })
    await compose(policy).executeOutcome(() => 'value', { deadline, runtime: { time } })
    expect(seen).toEqual([false, true])
  })

  it('rejects a context that did not come from the kernel', async () => {
    const copies: ExecutionContext[] = []
    await compose(inspecting((context) => copies.push({ ...context }))).execute(() => 'value')
    const [copy] = copies
    if (!copy) expect.unreachable()
    expect(() => isInterrupted(copy)).toThrow(TypeError)
    expect(() => signalIfInterruptible(copy)).toThrow(TypeError)
  })
})

describe('signalIfInterruptible', () => {
  it('returns the signal only if something could abort it', async () => {
    const seen: (AbortSignal | undefined)[] = []
    const policy = inspecting((context) => {
      const signal = signalIfInterruptible(context)
      if (signal) expect(signal).toBe(context.signal)
      seen.push(signal)
    })
    await compose(policy).execute(() => 'value')
    await compose(policy).execute(() => 'value', { signal: new AbortController().signal })
    expect(seen[0]).toBeUndefined()
    expect(seen[1]?.aborted).toBe(true)
  })

  it('counts a policy around it that can return first', async () => {
    const seen: (AbortSignal | undefined)[] = []
    const inner = inspecting((context) => seen.push(signalIfInterruptible(context)))
    const outer = definePolicy({ name: 'outer', wrap: (_context, next) => next() })
    await compose(outer, inner).execute(() => 'value')
    expect(seen[0]).toBeInstanceOf(AbortSignal)
  })
})

describe('an interrupted wait', () => {
  /** Work that rejects a number of microtasks after it is asked to stop. */
  function stoppingAfter(turns: number) {
    return ({ signal }: AttemptContext) =>
      new Promise<never>((_resolve, reject) => {
        const stop = async () => {
          for (let turn = 0; turn < turns; turn++) await Promise.resolve()
          reject(signal.reason)
        }
        signal.addEventListener('abort', () => void stop())
      })
  }

  it.each([
    { turns: 0, hasSettled: true },
    { turns: 1, hasSettled: true },
    { turns: 2, hasSettled: true },
    { turns: 3, hasSettled: false },
    { turns: 4, hasSettled: false },
  ])('ends with work that stops after $turns turns settled: $hasSettled', async (expected) => {
    const { turns, hasSettled } = expected
    const controller = new AbortController()
    let eligible: boolean | undefined
    const limiting = definePolicy({
      name: 'limiting',
      async wrap(_context, next) {
        const outcome = await next({ signal: controller.signal })
        // Another attempt could overlap the first until that one settles.
        eligible = next.checkRepetition().eligible
        return outcome
      },
    })
    const running = compose(limiting).executeOutcome(stoppingAfter(turns), {
      semantics: idempotent(),
    })
    controller.abort('stop')
    expect(await running).toMatchObject({ kind: 'cancelled', error: 'stop' })
    expect(eligible).toBe(hasSettled)
  })

  const stopped = ['attempt.settled', 'policy.exited', 'operation.settled']
  const abandoned = ['operation.settled', 'policy.exited', 'attempt.settled']

  it.each([
    { turns: 0, order: stopped },
    { turns: 1, order: stopped },
    { turns: 2, order: abandoned },
    { turns: 3, order: abandoned },
  ])('settles its operation around work that stops after $turns turns', async (expected) => {
    const { turns, order } = expected
    const controller = new AbortController()
    const recorder = createRecordingObserver()
    // A limit of its own makes the policy wait for its call.
    const limiting = defineReaction({
      name: 'limiting',
      begin: () => ({ signal: new AbortController().signal }),
    })
    const handle = compose(limiting).start(stoppingAfter(turns), {
      signal: controller.signal,
      observers: [recorder],
    })
    controller.abort('stop')
    await handle.quiescence
    const types = recorder.events.map(({ type }) => type)
    expect(types.filter((type) => order.includes(type))).toEqual(order)
  })
})
