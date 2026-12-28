import { describe, expect, it } from '@fixture/test-runner'
import { DeadlineExceededError } from '@resiliencejs/cancellation'
import {
  compose,
  definePolicy,
  failure,
  readOnly,
  RepetitionTimeoutError,
  success,
  type ExecutionDiagnostic,
  type ExecutionOptions,
  type Outcome,
  type Pipeline,
  type Policy,
} from '@resiliencejs/execution'
import { createRecordingObserver } from '@resiliencejs/execution/testing'
import { fixed } from '@resiliencejs/schedule'
import { Deadline, Duration } from '@resiliencejs/time'
import { createVirtualClock, type VirtualClock } from '@resiliencejs/time/testing'
import {
  aggregateErrors,
  deadline,
  fallback,
  poll,
  repeat,
  retry,
  timeout,
  when,
} from '../src/index.js'

const semantics = readOnly()
const seconds = (count: number) => Duration.seconds(count)

/** The outcome that a timeout reports, or undefined if it reports none. */
function lastOutcomeIn(outcome: Outcome<unknown>): Outcome<unknown> | undefined {
  if (outcome.kind !== 'timeout' || !DeadlineExceededError.is(outcome.error))
    throw new Error(`Expected a deadline to end the operation, not ${outcome.kind}`)
  return RepetitionTimeoutError.is(outcome.error) ? outcome.error.lastOutcome : undefined
}

const untilReady = (options: Pick<Parameters<typeof poll>[0], 'interval'> = {}) =>
  poll({ interval: '2s', ...options, until: (value) => value === 'ready' })
const endlessRetry = () => retry({ maxAttempts: Infinity, schedule: fixed('2s') })

/** Fails with a numbered error on each call. */
function createFailing() {
  let calls = 0
  return () => Promise.reject(new Error(`failure ${++calls}`))
}

const failed = (number: number) => ({ kind: 'failure', error: new Error(`failure ${number}`) })
const saw = (value: unknown) => ({ kind: 'success', value })

describe('a retry that runs out of time', () => {
  it('reports the last failure during backoff', async () => {
    const time = createVirtualClock()
    const result = compose(deadline('5s'), endlessRetry()).executeOutcome(createFailing(), {
      semantics,
      runtime: { time },
    })
    await time.advanceByAsync(seconds(5))
    expect(lastOutcomeIn(await result)).toMatchObject(failed(3))
  })

  it('reports the failure before the attempt that the deadline ended', async () => {
    for (const isCooperative of [true, false]) {
      const time = createVirtualClock()
      let calls = 0
      const result = compose(deadline('5s'), endlessRetry()).executeOutcome(
        async ({ signal }) => {
          if (++calls === 1) throw new Error('failure 1')
          await time.sleep(seconds(9), isCooperative ? signal : undefined)
        },
        { semantics, runtime: { time } },
      )
      await time.advanceByAsync(seconds(5))
      expect(lastOutcomeIn(await result)).toMatchObject(failed(1))
    }
  })

  it('counts an attempt that ran out of its own time', async () => {
    const time = createVirtualClock()
    const result = compose(deadline('5s'), endlessRetry(), timeout('1s')).executeOutcome(
      ({ signal }) => time.sleep(seconds(9), signal),
      { semantics, runtime: { time } },
    )
    await time.advanceByAsync(seconds(5))
    const last = lastOutcomeIn(await result)
    if (last === undefined) throw new Error('Expected a last outcome')
    // Nothing was repeated within the attempt.
    expect(lastOutcomeIn(last)).toBeUndefined()
  })

  it('reports a response that was selected for another try', async () => {
    const time = createVirtualClock()
    const result = compose(
      deadline('5s'),
      retry({ when: () => true, maxAttempts: Infinity, schedule: fixed('2s') }),
    ).executeOutcome(() => 503, { semantics, runtime: { time } })
    await time.advanceByAsync(seconds(5))
    expect(lastOutcomeIn(await result)).toMatchObject(saw(503))
  })

  it('reports the last failure instead of the errors collected so far', async () => {
    const time = createVirtualClock()
    const result = compose(
      deadline('5s'),
      retry({ maxAttempts: 9, schedule: fixed('2s'), exhaustion: aggregateErrors() }),
    ).executeOutcome(createFailing(), { semantics, runtime: { time } })
    await time.advanceByAsync(seconds(5))
    expect(lastOutcomeIn(await result)).toMatchObject(failed(3))
  })
})

describe('a poll that runs out of time', () => {
  it('reports the last value between observations and during one', async () => {
    for (const { delay, expected } of [
      { delay: 0, expected: 3 },
      { delay: 1.5, expected: 1 },
    ]) {
      const time = createVirtualClock()
      let calls = 0
      const result = compose(deadline('5s'), untilReady()).executeOutcome(
        async () => {
          const number = ++calls
          await time.sleep(Duration.milliseconds(delay * 1000))
          return number
        },
        { semantics, runtime: { time } },
      )
      await time.advanceByAsync(seconds(5))
      expect(lastOutcomeIn(await result)).toMatchObject(saw(expected))
    }
  })

  it('reports a value that the condition has yet to judge', async () => {
    const time = createVirtualClock()
    const result = compose(
      deadline('5s'),
      poll({ until: () => time.sleep(seconds(9)).then(() => true) }),
    ).executeOutcome(() => 'pending', { semantics, runtime: { time } })
    await time.advanceByAsync(seconds(9))
    expect(lastOutcomeIn(await result)).toMatchObject(saw('pending'))
  })
})

describe('without a completed call', () => {
  it('keeps the error that aborted the signal', async () => {
    for (const repeating of [endlessRetry(), untilReady(), compose()]) {
      for (const limit of [deadline('5s'), timeout('5s')]) {
        const time = createVirtualClock()
        let signal: AbortSignal | undefined
        const result = compose(limit, repeating).executeOutcome(
          (context) => {
            signal = context.signal
            return time.sleep(seconds(9))
          },
          { semantics, runtime: { time } },
        )
        await time.advanceByAsync(seconds(9))
        const outcome = await result
        expect(lastOutcomeIn(outcome)).toBeUndefined()
        expect(outcome.kind === 'timeout' && outcome.error).toBe(signal?.reason)
      }
    }
  })

  it('reports nothing about a retry that finished before the deadline', async () => {
    const time = createVirtualClock()
    const slow = definePolicy({
      name: 'slow',
      async wrap(_context, next) {
        const outcome = await next()
        await time.sleep(seconds(9))
        return outcome
      },
    })
    const result = compose(deadline('5s'), slow, endlessRetry()).executeOutcome(() => 'done', {
      semantics,
      runtime: { time },
    })
    await time.advanceByAsync(seconds(9))
    expect(lastOutcomeIn(await result)).toBeUndefined()
  })

  it('reports nothing about a repeat', async () => {
    const time = createVirtualClock()
    const result = compose(
      deadline('5s'),
      repeat({ times: 9, schedule: fixed('2s') }),
    ).executeOutcome(() => 'done', { semantics, runtime: { time } })
    await time.advanceByAsync(seconds(5))
    expect(lastOutcomeIn(await result)).toBeUndefined()
  })
})

describe('every limit', () => {
  const work = () => 'pending'
  type Run = (
    time: VirtualClock,
    options: ExecutionOptions & { semantics: typeof semantics },
  ) => {
    readonly outcome: Promise<Outcome<unknown>>
    readonly value: Promise<unknown>
  }
  const runBoth = (
    pipeline: Pipeline,
    options: ExecutionOptions & { semantics: typeof semantics },
  ): ReturnType<Run> => ({
    outcome: pipeline.executeOutcome(work, options),
    value: pipeline.execute(work, options),
  })
  const limits: Record<string, (repeating: Policy) => Run> = {
    deadline: (repeating) => (_time, options) =>
      runBoth(compose(deadline('5s'), repeating), options),
    timeout: (repeating) => (_time, options) => runBoth(compose(timeout('5s'), repeating), options),
    'a deadline around a conditional branch': (repeating) => (_time, options) =>
      runBoth(
        compose(
          deadline('5s'),
          when(() => true, { use: repeating }),
        ),
        options,
      ),
    'a limited continuation': (repeating) => (time, options) => {
      const limiting = definePolicy({
        name: 'limiting',
        wrap: (_context, next) => next({ deadline: Deadline.after(seconds(5), time) }),
      })
      return runBoth(compose(limiting, repeating), options)
    },
    'the deadline option': (repeating) => (time, options) =>
      runBoth(compose(repeating), { ...options, deadline: Deadline.after(seconds(5), time) }),
    'the deadline of a parent': (repeating) => (_time, options) => {
      const children = Promise.withResolvers<ReturnType<Run>>()
      void deadline('5s').executeOutcome(async (parent) => {
        const both = runBoth(compose(repeating), { ...options, parent })
        children.resolve(both)
        await both.outcome
      }, options)
      return {
        outcome: children.promise.then(({ outcome }) => outcome),
        value: children.promise.then(({ value }) => value),
      }
    },
  }

  for (const [name, limit] of Object.entries(limits)) {
    it(`reports the last outcome under ${name}, observed or not`, async () => {
      const again = retry({ when: () => true, maxAttempts: Infinity, schedule: fixed('2s') })
      for (const repeating of [untilReady(), again]) {
        for (const observers of [undefined, [createRecordingObserver()]]) {
          const time = createVirtualClock()
          const { outcome, value } = limit(repeating)(time, {
            semantics,
            runtime: { time },
            observers,
          })
          const thrown = value.catch((error: unknown) => error)
          await time.advanceByAsync(seconds(5))
          expect(lastOutcomeIn(await outcome)).toMatchObject(saw('pending'))
          const error = await thrown
          expect(RepetitionTimeoutError.is(error) && error.lastOutcome).toMatchObject(
            saw('pending'),
          )
        }
      }
    })
  }

  it('leaves the reason of a cancellation alone', async () => {
    for (const reason of ['stop', new DeadlineExceededError()]) {
      for (const { repeating, reply } of [
        { repeating: untilReady(), reply: work },
        { repeating: endlessRetry(), reply: createFailing() },
      ]) {
        const time = createVirtualClock()
        const controller = new AbortController()
        const result = compose(deadline('5s'), repeating).executeOutcome((): unknown => reply(), {
          semantics,
          runtime: { time },
          signal: controller.signal,
        })
        await time.advanceByAsync(seconds(1))
        controller.abort(reason)
        const outcome = await result
        expect(outcome.kind).toBe('cancelled')
        expect(outcome.kind === 'cancelled' && outcome.error).toBe(reason)
      }
    }
  })
})

describe('nested policies', () => {
  it('reports the outermost completed outcome', async () => {
    const time = createVirtualClock()
    let calls = 0
    const result = compose(deadline('5s'), untilReady(), endlessRetry()).executeOutcome(
      () => {
        if (++calls === 1) return 'pending'
        throw new Error('unreadable')
      },
      { semantics, runtime: { time } },
    )
    await time.advanceByAsync(seconds(5))
    expect(calls).toBe(3)
    expect(lastOutcomeIn(await result)).toMatchObject(saw('pending'))
  })

  it('reports the inner retry when no observation has completed', async () => {
    const time = createVirtualClock()
    const result = compose(deadline('5s'), untilReady(), endlessRetry()).executeOutcome(
      createFailing(),
      { semantics, runtime: { time } },
    )
    await time.advanceByAsync(seconds(5))
    expect(lastOutcomeIn(await result)).toMatchObject(failed(3))
  })

  it('reports each limit in turn when an outer retry continues after an inner one', async () => {
    const time = createVirtualClock()
    // The timeout ends at 3 and 8, and the deadline at 9 during the second backoff.
    const result = compose(
      deadline('9s'),
      endlessRetry(),
      timeout('3s'),
      endlessRetry(),
    ).executeOutcome(createFailing(), { semantics, runtime: { time } })
    await time.advanceByAsync(seconds(9))
    const last = lastOutcomeIn(await result)
    if (last === undefined) throw new Error('Expected a last outcome')
    expect(lastOutcomeIn(last)).toMatchObject(failed(4))
  })

  it('lets a fallback read the last outcome', async () => {
    const time = createVirtualClock()
    const result = compose(
      fallback((outcome) => lastOutcomeIn(outcome)),
      deadline('5s'),
      untilReady(),
    ).execute(() => 'pending', { semantics, runtime: { time } })
    await time.advanceByAsync(seconds(5))
    expect(await result).toMatchObject(saw('pending'))
  })
})

describe('limits that are overdue together', () => {
  const both = [deadline('6s'), timeout('5s')] as const

  it('reports the last outcome when timers are late', async () => {
    for (const observers of [undefined, [createRecordingObserver()]]) {
      const time = createVirtualClock()
      const options = { semantics, runtime: { time }, observers }
      const limited = { ...options, deadline: Deadline.after(seconds(6), time) }
      const results = [
        compose(...both, untilReady()).executeOutcome(() => 'pending', options),
        compose(timeout('5s'), untilReady()).executeOutcome(() => 'pending', limited),
      ]
      await time.advanceByAsync(seconds(1))
      // One jump passes both limits, as when something blocks the event loop.
      time.advanceBy(seconds(9))
      for (const result of results)
        expect(lastOutcomeIn(await result)).toMatchObject(saw('pending'))
    }
  })

  it('reports an inner retry when the poll around both has no value', async () => {
    const time = createVirtualClock()
    const result = compose(
      deadline('6s'),
      untilReady(),
      timeout('5s'),
      endlessRetry(),
    ).executeOutcome(createFailing(), { semantics, runtime: { time } })
    await time.advanceByAsync(seconds(1))
    time.advanceBy(seconds(9))
    expect(lastOutcomeIn(await result)).toMatchObject(failed(1))
  })
})

describe('calls of a custom policy', () => {
  /** Calls the layers below twice, a second apart, and waits for both. */
  const overlapping = (time: VirtualClock) =>
    definePolicy({
      name: 'overlapping',
      requiresSemantics: true,
      async wrap(_context, next) {
        const first = next()
        await time.sleep(seconds(1))
        const [outcome] = await Promise.all([first, next()])
        return outcome
      },
    })

  it('that overlap report the outermost outcome of either', async () => {
    for (const lucky of [1, 2]) {
      const time = createVirtualClock()
      let calls = 0
      const result = compose(
        deadline('8s'),
        overlapping(time),
        untilReady(),
        endlessRetry(),
      ).executeOutcome(
        () => {
          if (++calls === lucky) return 'pending'
          throw new Error('unreadable')
        },
        { semantics: readOnly({ concurrencySafe: true }), runtime: { time } },
      )
      await time.advanceByAsync(seconds(8))
      expect(lastOutcomeIn(await result)).toMatchObject(saw('pending'))
    }
  })

  it('that overlap report the latest of equally outer outcomes', async () => {
    const time = createVirtualClock()
    let calls = 0
    // The calls happen at 0, 2 and 4, and at 1, 3 and 5.
    const result = compose(deadline('5500ms'), overlapping(time), untilReady()).executeOutcome(
      () => ++calls,
      { semantics: readOnly({ concurrencySafe: true }), runtime: { time } },
    )
    await time.advanceByAsync(seconds(6))
    expect(lastOutcomeIn(await result)).toMatchObject(saw(6))
  })

  it('that an earlier limit ended report nothing later', async () => {
    const time = createVirtualClock()
    let calls = 0
    const again = definePolicy({
      name: 'again',
      requiresSemantics: true,
      async wrap(_context, next) {
        await next()
        return next()
      },
    })
    // The first poll sees a value and then hangs until its timeout. The second sees none.
    const result = compose(deadline('5s'), again, timeout('3s'), untilReady()).executeOutcome(
      () => (++calls === 1 ? 'pending' : new Promise<string>(() => {})),
      { semantics: readOnly({ concurrencySafe: true }), runtime: { time } },
    )
    await time.advanceByAsync(seconds(5))
    expect(calls).toBe(3)
    expect(lastOutcomeIn(await result)).toBeUndefined()
  })
})

describe('separate operations', () => {
  it('never see the outcomes of others that share their deadline', async () => {
    const time = createVirtualClock()
    const shared = Deadline.after(seconds(5), time)
    const options = { semantics, runtime: { time } }
    const results = await Promise.all([
      deadline('9s').executeOutcome(
        async (parent) => {
          const children = ['first', 'second'].map((value) =>
            untilReady().executeOutcome(() => value, { ...options, parent }),
          )
          await time.advanceByAsync(seconds(5))
          return Promise.all(children)
        },
        { ...options, deadline: shared },
      ),
      compose(deadline(shared), untilReady()).executeOutcome(() => 'third', options),
    ])
    // The parent repeated nothing itself.
    expect(lastOutcomeIn(results[0])).toBeUndefined()
    expect(lastOutcomeIn(results[1])).toMatchObject(saw('third'))
  })

  it('gives each child of a scope its own error', async () => {
    const time = createVirtualClock()
    const children: Promise<Outcome<string>>[] = []
    const parent = deadline('5s').executeOutcome(
      async (context) => {
        for (const value of ['first', 'second'])
          children.push(untilReady().executeOutcome(() => value, { semantics, parent: context }))
        await Promise.all(children)
      },
      { runtime: { time } },
    )
    await time.advanceByAsync(seconds(5))
    const [first, second] = await Promise.all(children)
    if (!first || !second) throw new Error('Expected two children')
    expect(lastOutcomeIn(first)).toMatchObject(saw('first'))
    expect(lastOutcomeIn(second)).toMatchObject(saw('second'))
    expect(lastOutcomeIn(await parent)).toBeUndefined()
  })

  it('treats an error rethrown from a child as the interruption of its parent', async () => {
    const options = { semantics }
    const poller = untilReady()
    const passing = {
      throwing: definePolicy({
        name: 'throwing',
        wrap: async (parent) => {
          await poller.execute(() => 'pending', { ...options, parent })
          throw new Error('unreachable')
        },
      }),
      returning: definePolicy<string>({
        name: 'returning',
        suppliesValue: true,
        wrap: (parent) => poller.executeOutcome(() => 'pending', { ...options, parent }),
      }),
      fallback: fallback((_outcome, parent) =>
        poller.execute(() => 'pending', { ...options, parent }),
      ),
    }
    for (const [name, policy] of Object.entries(passing)) {
      const time = createVirtualClock()
      const diagnostics: ExecutionDiagnostic[] = []
      const recorder = createRecordingObserver()
      const result = compose(deadline('5s'), policy).executeOutcome(
        () => Promise.reject(new Error('unavailable')),
        {
          runtime: { time },
          observers: [recorder],
          onDiagnostic: (diagnostic) => diagnostics.push(diagnostic),
        },
      )
      await time.advanceByAsync(seconds(5))
      expect(lastOutcomeIn(await result)).toBeUndefined()
      expect(diagnostics).toEqual([])
      const exits = recorder.events.flatMap((event) =>
        event.type === 'policy.exited' ? [[event.policyName, event.outcome]] : [],
      )
      expect(exits).toContainEqual([name, 'timeout'])
    }
  })
})

describe('the error', () => {
  it('is a deadline error with a stable code that recognizes only its own kind', () => {
    const error = new RepetitionTimeoutError({ lastOutcome: success('secret') })
    expect(DeadlineExceededError.is(error)).toBe(true)
    expect(error).toMatchObject({
      name: 'RepetitionTimeoutError',
      code: 'ERR_DEADLINE_EXCEEDED',
      lastOutcome: { kind: 'success', value: 'secret' },
    })
    expect(RepetitionTimeoutError.is(error)).toBe(true)
    expect(RepetitionTimeoutError.is(new DeadlineExceededError())).toBe(false)
    expect(RepetitionTimeoutError.is(undefined)).toBe(false)
  })

  it('of an operation has the original error as its cause', async () => {
    const time = createVirtualClock()
    const cause = new Error('secret')
    const result = compose(deadline('5s'), endlessRetry()).execute(() => Promise.reject(cause), {
      semantics,
      runtime: { time },
    })
    const thrown = result.catch((error: unknown) => error)
    await time.advanceByAsync(seconds(5))
    const error = await thrown
    if (!RepetitionTimeoutError.is(error)) throw new Error('Expected a last outcome')
    expect(error.cause).toBe(cause)
    expect(error.message).not.toContain('secret')
  })

  it('has the last error as its cause and discloses nothing in its message', () => {
    const cause = new Error('secret')
    const afterFailure = new RepetitionTimeoutError({ lastOutcome: failure(cause) })
    const afterSuccess = new RepetitionTimeoutError({ lastOutcome: success('secret') })
    expect(afterFailure.cause).toBe(cause)
    expect('cause' in afterSuccess).toBe(false)
    expect(afterFailure.message).not.toContain('secret')
    expect(afterSuccess.message).toBe(afterFailure.message)
  })
})
