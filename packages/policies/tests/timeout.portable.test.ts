import { describe, expect, it } from '@fixture/test-runner'
import { DeadlineExceededError, ScopeDisposedError } from '@resiliencejs/cancellation'
import {
  AttributeKey,
  compose,
  definePolicy,
  execute,
  operation,
  readOnly,
  type AttemptContext,
  type LifecycleEvent,
} from '@resiliencejs/execution'
import { createRecordingObserver } from '@resiliencejs/execution/testing'
import { Deadline, Duration, MonotonicInstant, type TimeSource } from '@resiliencejs/time'
import { systemTimeSource } from '@resiliencejs/time/system'
import { createVirtualClock, type VirtualClock } from '@resiliencejs/time/testing'
import { fallbackValue, timeout } from '../src/index.js'

const second = Duration.seconds(1)

/** A time source on the same timeline as the clock, some of whose methods are replaced. */
function withOverrides(clock: VirtualClock, overrides: Partial<TimeSource>): TimeSource {
  return {
    wallNow: () => clock.wallNow(),
    monotonicNow: () => clock.monotonicNow(),
    sleep: (duration, options) => clock.sleep(duration, options),
    schedule: (delay, callback) => clock.schedule(delay, callback),
    ...overrides,
  }
}

describe('a timeout around uncooperative work', () => {
  it('settles at expiry and stays outstanding until the work finishes', async () => {
    const time = createVirtualClock()
    const recorder = createRecordingObserver()
    let signal: AbortSignal | undefined
    const handle = compose(timeout('1s')).start(
      (context) => {
        signal = context.signal
        return time.sleep(Duration.seconds(3))
      },
      { runtime: { time }, observers: [recorder] },
    )
    await time.advanceByAsync(second)
    expect(signal?.aborted).toBe(true)
    const outcome = await handle.outcome
    expect(outcome.kind).toBe('timeout')
    if (outcome.kind === 'timeout') expect(DeadlineExceededError.is(outcome.error)).toBe(true)
    expect(handle.outstandingWork).toBe(1)
    await time.advanceByAsync(Duration.seconds(2))
    await handle.quiescence
    expect(handle.outstandingWork).toBe(0)
    expect(await handle.outcome).toBe(outcome)
    expect(
      recorder.events.flatMap((event) =>
        event.type === 'attempt.settled' ? [[event.outcome, event.late]] : [],
      ),
    ).toEqual([['success', true]])
    expect(time.pendingTimerCount).toBe(0)
  })
})

describe('an attempt that finishes in time', () => {
  it('aborts its signal before anything classifies or observes its outcome', async () => {
    const seen: string[] = []
    let signal: AbortSignal | undefined
    const record = (source: string) => seen.push(`${source}: ${signal?.aborted}`)
    await timeout('1s').execute(
      async (context) => {
        signal = context.signal
        await Promise.resolve()
      },
      {
        classifiers: [
          () => {
            record('classifier')
            return {}
          },
        ],
        observers: [{ onEvent: ({ type }) => type === 'attempt.settled' && record(type) }],
      },
    )
    expect(seen.length).toBeGreaterThanOrEqual(2)
    expect(seen.every((entry) => entry.endsWith('true'))).toBe(true)
  })

  it('accepts no child operation once its work returns, even if its signal was read', async () => {
    let start: (() => unknown) | undefined
    let children = 0
    const running = timeout('1s').execute((context) => {
      expect(context.signal.aborted).toBe(false)
      start = () => execute(() => children++, { parent: context })
      return 'value'
    })
    const child = start?.()
    await expect(child).rejects.toThrow(ScopeDisposedError)
    await expect(running).resolves.toBe('value')
    expect(children).toBe(0)
  })

  it.each([
    ['times out', (time: VirtualClock) => time.advanceBy(second)],
    ['is cancelled', (_: VirtualClock, controller: AbortController) => controller.abort()],
  ])('accepts no child operation if it %s before its work returns', async (_, interrupt) => {
    const time = createVirtualClock()
    const controller = new AbortController()
    let start: (() => unknown) | undefined
    const running = timeout('1s').executeOutcome(
      (context) => {
        expect(context.signal.aborted).toBe(false)
        start = () => execute(() => 'child', { parent: context })
        interrupt(time, controller)
      },
      { runtime: { time }, signal: controller.signal },
    )
    await expect(start?.()).rejects.toThrow(ScopeDisposedError)
    expect((await running).kind).not.toBe('success')
  })

  it.each([
    ['operation', 'cancelled'],
    ['operation', 'timeout'],
    ['call', 'cancelled'],
    ['call', 'timeout'],
  ])(
    'keeps the first of a cancellation of its %s and the deadline when it is %s',
    async (target, first) => {
      const time = createVirtualClock()
      const controller = new AbortController()
      const { signal } = controller
      const received: string[] = []
      const limiting = definePolicy({
        name: 'limiting',
        async wrap(_context, next) {
          const deadline = Deadline.after(second, time)
          const outcome = await next({ deadline, signal: target === 'call' ? signal : undefined })
          received.push(outcome.kind)
          return outcome
        },
      })
      const work = async (context: AttemptContext) => {
        expect(context.signal.aborted).toBe(false)
        await Promise.resolve()
      }
      const outcome = await compose(limiting).executeOutcome(work, {
        runtime: { time },
        signal: target === 'operation' ? signal : undefined,
        classifiers: [
          () => {
            if (first === 'cancelled') controller.abort()
            time.advanceBy(second)
            controller.abort()
            return {}
          },
        ],
      })
      expect(received).toEqual([first])
      // The operation has no deadline of its own, so only its cancellation can interrupt it.
      expect(outcome.kind).toBe(target === 'operation' ? 'cancelled' : first)
      expect(time.pendingTimerCount).toBe(0)
    },
  )

  const unavailable = new Error('unavailable')
  it.each([
    ['returns', () => 'value'],
    ['resolves', () => Promise.resolve('value')],
    [
      'throws',
      () => {
        throw unavailable
      },
    ],
  ])('keeps its result if no timer can be scheduled once it %s', async (ending, work) => {
    const kind = ending === 'throws' ? 'failure' : 'success'
    const clock = createVirtualClock()
    let timers = 0
    const time = withOverrides(clock, {
      schedule(delay, callback) {
        if (++timers > 1) throw new Error('No more timers')
        return clock.schedule(delay, callback)
      },
    })
    const recorder = createRecordingObserver()
    for (const observers of [[], [recorder]]) {
      timers = 0
      const handle = compose(timeout('1s')).start(
        ({ signal }) => {
          expect(signal.aborted).toBe(false)
          return work()
        },
        { runtime: { time }, observers },
      )
      const outcome = await handle.outcome
      expect(outcome.kind).toBe(kind)
      if (outcome.kind === 'success') expect(outcome.value).toBe('value')
      else expect(outcome.error).toBe(unavailable)
      await handle.quiescence
      expect(handle.outstandingWork).toBe(0)
      expect(clock.pendingTimerCount).toBe(0)
    }
    expect(
      recorder.events.flatMap((event) => (event.type === 'attempt.settled' ? [event.outcome] : [])),
    ).toEqual([kind])
  })

  it.each([
    ['returns', () => 'value'],
    ['resolves', () => Promise.resolve('value')],
  ])('is released even if the clock fails once its work %s', async (_, work) => {
    const clock = createVirtualClock()
    let failures = 0
    const time = withOverrides(clock, {
      monotonicNow() {
        if (failures-- > 0) throw new Error('No clock')
        return clock.monotonicNow()
      },
    })
    let signal: AbortSignal | undefined
    const aborted: unknown[] = []
    const classifiers = [
      () => {
        aborted.push(signal?.aborted)
        return {}
      },
    ]
    const start = (count: number, readsSignal: boolean) => {
      failures = 0
      signal = undefined
      return compose(timeout('1s')).start(
        (context) => {
          if (readsSignal) signal = context.signal
          const result = work()
          failures = count
          return result
        },
        { runtime: { time }, classifiers },
      )
    }
    for (const readsSignal of [true, false]) {
      const recovering = start(1, readsSignal)
      expect((await recovering.outcome).kind).toBe('success')
      await recovering.quiescence
      expect(aborted[0]).toBe(readsSignal ? true : undefined)
      aborted.length = 0
      const broken = start(Infinity, readsSignal)
      const outcome = await broken.outcome
      expect(outcome).toMatchObject({
        kind: 'failure',
        failureSource: 'policy-exception',
        error: { message: 'No clock' },
      })
      expect(broken.outstandingWork).toBe(0)
      aborted.length = 0
    }
  })

  it('still times out if classifying its outcome takes longer than the budget', async () => {
    const time = createVirtualClock()
    const outcome = await timeout('1s').executeOutcome(
      async ({ signal }) => {
        await Promise.resolve()
        return signal.aborted
      },
      {
        runtime: { time },
        classifiers: [
          () => {
            time.advanceBy(second)
            return {}
          },
        ],
      },
    )
    expect(outcome.kind).toBe('timeout')
  })
})

it('classifies a timeout once as it passes through fallbacks', async () => {
  const time = createVirtualClock()
  const classified: string[] = []
  const layers = [fallbackValue('a'), fallbackValue('b'), fallbackValue('c')]
  const running = compose(timeout('1s'), ...layers).executeOutcome(
    ({ signal }) =>
      new Promise((_, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason))
      }),
    {
      runtime: { time },
      classifiers: [
        ({ kind }) => {
          classified.push(kind)
          return {}
        },
      ],
    },
  )
  await time.advanceByAsync(second)
  await running
  // The attempt, the timeout shared by the fallbacks, then the caller's.
  expect(classified).toEqual(['failure', 'timeout', 'timeout'])
})

describe('the time budget', () => {
  // Only the system clock moves while these run, so they have to wait for it.
  const pause = () => {
    const end = systemTimeSource.monotonicNow().add(Duration.milliseconds(300))
    while (MonotonicInstant.compare(systemTimeSource.monotonicNow(), end) < 0);
  }

  it.each([
    [
      'an observer',
      {
        observers: [
          { onEvent: ({ type }: LifecycleEvent) => type === 'operation.started' && pause() },
        ],
      },
    ],
    [
      'an ID generator',
      {
        runtime: {
          generateId: (() => {
            // The operation gets its ID before it starts, and the policy after.
            let ids = 0
            return () => {
              if (++ids === 2) pause()
              return Symbol()
            }
          })(),
        },
      },
    ],
  ])('excludes the time that %s takes before the policy is entered', async (_, options) => {
    const work = ({ operation: { startedAt }, attempt }: AttemptContext) =>
      attempt.startedAt.since(startedAt)
    const waited = await timeout('200ms').execute(work, options)
    expect(Duration.compare(waited, Duration.milliseconds(300))).toBeGreaterThanOrEqual(0)
  })

  it('starts afresh at each entry and not at operation start', async () => {
    const time = createVirtualClock()
    const retrying = definePolicy({
      name: 'retrying',
      async wrap(_context, next) {
        await time.sleep(second)
        const outcome = await next()
        return outcome.kind === 'timeout' ? next({ attemptType: 'retry' }) : outcome
      },
    })
    const started: bigint[] = []
    const result = compose(retrying, timeout('2s')).execute(
      async ({ attempt }) => {
        started.push(attempt.startedAt.nanoseconds)
        // Longer than the budget at first, then within it.
        await time.sleep(Duration.milliseconds(attempt.number === 1 ? 2500 : 1500))
        return attempt.number
      },
      { runtime: { time }, semantics: readOnly({ concurrencySafe: true }) },
    )
    await time.advanceByAsync(Duration.seconds(5))
    expect(await result).toBe(2)
    expect(started).toEqual([1_000_000_000n, 3_000_000_000n])
  })

  it('narrows an inherited deadline and never extends it', async () => {
    const seconds = (count: number) => Duration.seconds(count)
    for (const [inherited, own, expected] of [
      [1, 2, 1],
      [2, 1, 1],
    ] as const) {
      const time = createVirtualClock()
      const deadline = Deadline.after(seconds(inherited), time)
      const waiting = () => time.sleep(seconds(5))
      const handles = [
        timeout(seconds(own)).start(waiting, { runtime: { time }, deadline }),
        compose(timeout(seconds(inherited)), timeout(seconds(own))).start(waiting, {
          runtime: { time },
        }),
      ]
      let settled = 0
      for (const { outcome } of handles) void outcome.then(() => settled++)
      await time.advanceByAsync(seconds(expected).subtract(Duration.nanoseconds(1)))
      expect(settled).toBe(0)
      await time.advanceByAsync(Duration.nanoseconds(1))
      for (const { outcome } of handles) expect((await outcome).kind).toBe('timeout')
    }
  })

  it('expires at once with nothing downstream when it is zero', async () => {
    const recorder = createRecordingObserver()
    let calls = 0
    const pipeline = compose(timeout('0s', { instance: 'outer' }), timeout('1s'))
    const outcome = await pipeline.executeOutcome(() => ++calls, { observers: [recorder] })
    expect(outcome.kind).toBe('timeout')
    expect((await timeout('0s').executeOutcome(() => ++calls)).kind).toBe('timeout')
    expect(calls).toBe(0)
    expect(recorder.events.map(({ type }) => type)).toEqual([
      'operation.started',
      'policy.entered',
      'policy.exited',
      'operation.settled',
      'operation.quiescent',
    ])
  })

  it('is independent for concurrent operations that share the policy', async () => {
    const time = createVirtualClock()
    const limited = timeout('2s')
    const run = (duration: Duration) =>
      limited.executeOutcome(() => time.sleep(duration), { runtime: { time } })
    const first = run(Duration.seconds(5))
    await time.advanceByAsync(second)
    const later = run(Duration.milliseconds(1500))
    await time.advanceByAsync(second)
    expect((await first).kind).toBe('timeout')
    await time.advanceByAsync(second)
    expect((await later).kind).toBe('success')
  })
})

describe('results that beat the timeout', () => {
  it('preserves an earlier cancellation and its reason', async () => {
    const reason = { stop: true }
    for (const [duration, cancelledBeforeEntry] of [
      ['0s', true],
      ['1s', true],
      ['1s', false],
    ] as const) {
      const time = createVirtualClock()
      const controller = new AbortController()
      if (cancelledBeforeEntry) controller.abort(reason)
      const limited = timeout(duration)
      const results = [limited, compose(limited)].map((form) =>
        form.executeOutcome(() => time.sleep(Duration.seconds(5)), {
          runtime: { time },
          signal: controller.signal,
        }),
      )
      controller.abort(reason)
      await time.advanceByAsync(second)
      for (const outcome of await Promise.all(results)) {
        expect(outcome.kind).toBe('cancelled')
        if (outcome.kind === 'cancelled') expect(outcome.error).toBe(reason)
      }
    }
  })

  it('passes on the original failure and releases its timer', async () => {
    const time = createVirtualClock()
    const error = new Error('unavailable')
    const failing = operation(() => Promise.reject(error), readOnly())
    await expect(timeout('1s').execute(failing, { runtime: { time } })).rejects.toBe(error)
    expect(time.pendingTimerCount).toBe(0)
  })
})

describe('direct execution', () => {
  it('runs work through start, execute and executeOutcome', async () => {
    const limited = timeout(second)
    expect(await limited.execute(() => Promise.resolve('value'))).toBe('value')
    const outcome = await limited.executeOutcome(() => 'value')
    expect(outcome.kind === 'success' && outcome.value).toBe('value')
    const handle = limited.start(() => 'value')
    expect((await handle.outcome).kind).toBe('success')
    await handle.quiescence
  })
})

describe('the instance identifier', () => {
  it('distinguishes timeouts in lifecycle events', async () => {
    const recorder = createRecordingObserver()
    const pipeline = compose(timeout('2s', { instance: 'request-timeout' }), timeout('1s'))
    await pipeline.execute(() => 'value', { observers: [recorder] })
    expect(
      recorder.events.flatMap((event) =>
        event.type === 'policy.entered' ? [[event.policyName, event.policyInstance]] : [],
      ),
    ).toEqual([
      ['timeout', 'request-timeout'],
      ['timeout', undefined],
    ])
  })
})

describe('construction', () => {
  it('returns an immutable policy', () => {
    expect(Object.isFrozen(timeout('1s'))).toBe(true)
  })

  it('rejects invalid duration text', () => {
    for (const text of ['', 'nonsense', '-1s', '100']) {
      expect(() => timeout(text)).toThrow(RangeError)
    }
  })
  it('rejects values of the wrong type', () => {
    const invalid: unknown = 100
    expect(() => timeout(invalid as string)).toThrow(TypeError)
    expect(() => timeout('1s', { instance: invalid as string })).toThrow(TypeError)
  })
})

it('gives a context derived after the call ended the same signal and deadline', async () => {
  const key = new AttributeKey<string>('test.key')
  let context: AttemptContext | undefined
  await timeout('1h').execute((received) => {
    context = received
    return Promise.resolve('value')
  })
  if (context === undefined) return expect.unreachable()
  const derived = context.withAttribute(key, 'value')
  expect(derived.attributes.get(key)).toBe('value')
  expect(derived.deadline).toBe(context.deadline)
  expect(derived.deadline).not.toBe(Deadline.never)
  expect(derived.signal).toBe(context.signal)
  expect(derived.signal.aborted).toBe(true)
})
