import { describe, expect, it } from '@fixture/test-runner'
import { Deadline, Duration } from '@resiliencejs/time'
import { createVirtualClock } from '@resiliencejs/time/testing'
import { compose, definePolicy, type ExecutionContext, type PolicyContext } from '../src/index.js'
import { isInterrupted, signalIfInterruptible } from '../src/internal.js'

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
