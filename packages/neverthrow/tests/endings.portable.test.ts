import { describe, expect, it } from '@fixture/test-runner'
import {
  aggregateErrors,
  compose,
  DeadlineExceededError,
  deadline,
  definePolicy,
  Duration,
  fallback,
  fixed,
  idempotent,
  immediate,
  nonIdempotent,
  poll,
  PollingExhaustedError,
  readOnly,
  rejected,
  RejectionError,
  repeat,
  retry,
  timeout,
  UnsafeRepetitionError,
  type Policy,
} from '@resiliencejs/core'
import { createVirtualClock, type VirtualClock } from '@resiliencejs/time/testing'
import { err, ok, type Result } from 'neverthrow'
import {
  executeResult,
  ExhaustedError,
  ResultError,
  TimedOutError,
  UnsafeToRepeatError,
} from '../src/index.js'

const semantics = readOnly()
const isBusy = (error: string) => error.startsWith('busy')
const twice = retry({ maxAttempts: 2, schedule: immediate() })

type Reply = Result<string, string>

/** Returns each reply in turn, throwing those that are errors. */
function replying(...replies: readonly (Reply | Error)[]) {
  let calls = 0
  return {
    work: (): Reply => {
      const reply = replies[calls]
      calls += 1
      if (reply === undefined) throw new Error('Expected no more calls')
      if (reply instanceof Error) throw reply
      return reply
    },
    get calls() {
      return calls
    },
  }
}

const never = () => new Promise<Reply>(() => {})
const runtimeOf = (time: VirtualClock) => ({ time, random: { next: () => 0 } })

function errorOf(result: Result<unknown, unknown>): unknown {
  if (result.isOk()) throw new Error('Expected an err')
  return result.error
}

async function rejectionOf(result: Promise<unknown>): Promise<unknown> {
  try {
    await result
  } catch (error) {
    return error
  }
  throw new Error('Expected a rejection')
}

describe('running out of calls', () => {
  it('reports the last err when attempts run out', async () => {
    const { work } = replying(err('busy 1'), err('busy 2'))
    const error = errorOf(
      await executeResult(work, { pipeline: twice, retryable: isBusy, semantics }),
    )
    expect(ExhaustedError.is(error) && error.lastErr).toEqual({ error: 'busy 2' })
    expect(error).toMatchObject({ code: 'ERR_RESULT_EXHAUSTED' })
    expect(error).not.toHaveProperty('cause')
    expect(String(error)).not.toContain('busy')
  })

  it('returns the err unchanged without a retry to run out', async () => {
    const busy: Reply = err('busy')
    expect(await executeResult(() => busy, { pipeline: timeout('1s'), retryable: isBusy })).toBe(
      busy,
    )
  })

  it('returns a final err unchanged after earlier retries', async () => {
    const missing: Reply = err('missing')
    const { work } = replying(err('busy'), missing)
    const pipeline = compose(twice, retry({ maxAttempts: 2, schedule: immediate() }))
    expect(await executeResult(work, { pipeline, retryable: isBusy, semantics })).toBe(missing)
  })

  it('returns a final err unchanged after an inner retry ran out on another', async () => {
    const missing: Reply = err('missing')
    const { work } = replying(err('busy'), err('busy'), missing)
    const pipeline = compose(twice, twice)
    expect(await executeResult(work, { pipeline, retryable: isBusy, semantics })).toBe(missing)
  })

  it('keeps the errors that aggregation or a handler supplies as the cause', async () => {
    const supplied = new Error('gave up')
    const exhaustions = [aggregateErrors(), () => supplied, () => Promise.resolve(supplied)]
    for (const exhaustion of exhaustions) {
      const pipeline = retry({ maxAttempts: 2, schedule: immediate(), exhaustion })
      const { work } = replying(err('busy 1'), err('busy 2'))
      const error = errorOf(await executeResult(work, { pipeline, retryable: isBusy, semantics }))
      expect(ExhaustedError.is(error) && error.lastErr).toEqual({ error: 'busy 2' })
      if (!(error instanceof ExhaustedError)) throw new Error('Expected exhaustion')
      if (typeof exhaustion === 'function') expect(error.cause).toBe(supplied)
      else expect(error.cause).toMatchObject({ errors: [{ error: 'busy 1' }, { error: 'busy 2' }] })
    }
  })

  it('accepts a handler that returns the error it was given', async () => {
    const pipeline = retry({
      maxAttempts: 1,
      exhaustion: ({ outcome }) =>
        outcome.kind === 'failure' && outcome.error instanceof Error
          ? outcome.error
          : new Error('Expected a failure'),
    })
    const { work } = replying(err('busy'))
    const error = errorOf(await executeResult(work, { pipeline, retryable: isBusy, semantics }))
    expect(ExhaustedError.is(error) && error.lastErr).toEqual({ error: 'busy' })
  })

  it('reports exhaustion when a handler replaces attempt timeouts', async () => {
    const time = createVirtualClock()
    const supplied = new Error('gave up')
    const pipeline = compose(
      retry({ maxAttempts: 2, schedule: immediate(), exhaustion: () => supplied }),
      timeout('10ms'),
    )
    let calls = 0
    const result = executeResult(
      () => {
        calls += 1
        if (calls === 1) throw new Error('offline')
        return never()
      },
      { pipeline, retryable: isBusy, semantics, runtime: runtimeOf(time) },
    )
    await time.advanceByAsync(Duration.milliseconds(10))
    const error = errorOf(await result)
    expect(ExhaustedError.is(error)).toBe(true)
    expect(error).toMatchObject({ cause: supplied, lastErr: undefined })
  })

  it('reports exhaustion when the timed-out attempt throws as it is aborted', async () => {
    const time = createVirtualClock()
    const supplied = new Error('gave up')
    const pipeline = compose(
      retry({ maxAttempts: 2, schedule: immediate(), exhaustion: () => supplied }),
      timeout('10ms'),
    )
    let calls = 0
    const result = executeResult(
      ({ signal }) => {
        calls += 1
        if (calls === 1) return err('busy')
        return new Promise<Reply>((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(new Error('aborted')))
        })
      },
      { pipeline, retryable: isBusy, semantics, runtime: runtimeOf(time) },
    )
    await time.advanceByAsync(Duration.milliseconds(10))
    const error = errorOf(await result)
    expect(ExhaustedError.is(error)).toBe(true)
    expect(error).toMatchObject({ cause: supplied, lastErr: { error: 'busy' } })
  })

  it('reports exhaustion of a schedule', async () => {
    const once = immediate().limit(1)
    const { work } = replying(err('busy 1'), err('busy 2'))
    const pipeline = retry({ maxAttempts: 9, schedule: once })
    const error = errorOf(await executeResult(work, { pipeline, retryable: isBusy, semantics }))
    expect(ExhaustedError.is(error) && error.lastErr).toEqual({ error: 'busy 2' })
  })

  it('reports polling that ran out, with the last err if there was one', async () => {
    const pipeline = compose(
      poll({ until: (value) => value === 'ready', maxObservations: 2, interval: '0ms' }),
      twice,
    )
    for (const [first, lastErr] of [
      [[], undefined],
      [[err('busy')], { error: 'busy' }],
    ] as const) {
      const { work } = replying(...first, ok('pending'), ok('pending'))
      const error = errorOf(await executeResult(work, { pipeline, retryable: isBusy, semantics }))
      expect(ExhaustedError.is(error)).toBe(true)
      if (!(error instanceof ExhaustedError)) throw new Error('Expected exhaustion')
      expect(error.lastErr).toEqual(lastErr)
      expect(PollingExhaustedError.is(error.cause) && error.cause.lastValue).toBe('pending')
    }
  })
})

describe('overlapping retries', () => {
  it('reports exhaustion for whichever overlapping err the retry returned', async () => {
    const hedge = definePolicy({
      name: 'hedge',
      requiresSemantics: true,
      async wrap(_context, next) {
        const [first] = await Promise.all([next(), next({ attemptType: 'hedge' })])
        return first
      },
    })
    for (const second of [err('missing'), new Error('offline')]) {
      const { work } = replying(err('busy'), second)
      const pipeline = compose(retry({ maxAttempts: 1 }), hedge)
      const error = errorOf(await executeResult(work, { pipeline, retryable: isBusy, semantics }))
      expect(ExhaustedError.is(error) && error.lastErr).toEqual({ error: 'busy' })
    }
  })

  it('matches each decision to the attempts of the retry that made it', async () => {
    // Returns the first branch, though the second one receives an err before it runs out.
    const both = definePolicy({
      name: 'both',
      requiresSemantics: true,
      async wrap(_context, next) {
        const [first] = await Promise.all([next(), next({ attemptType: 'hedge' })])
        return first
      },
    })
    let calls = 0
    const error = errorOf(
      await executeResult(
        async () => {
          calls += 1
          const call = calls
          await Promise.resolve()
          return err(`busy ${call}`)
        },
        {
          // Deciding later lets the err of the second branch arrive first.
          pipeline: compose(both, retry({ maxAttempts: 1, when: () => Promise.resolve(true) })),
          retryable: isBusy,
          semantics: readOnly(),
        },
      ),
    )
    expect(ExhaustedError.is(error) && error.lastErr).toEqual({ error: 'busy 1' })
  })
})

describe('unsafe repetition', () => {
  it('reports a suppressed retry with its reason', async () => {
    const { work } = replying(err('busy'))
    const error = errorOf(
      await executeResult(work, { pipeline: twice, retryable: isBusy, semantics: nonIdempotent() }),
    )
    expect(UnsafeToRepeatError.is(error) && error.lastErr).toEqual({ error: 'busy' })
    expect(error).toMatchObject({
      code: 'ERR_RESULT_UNSAFE_TO_REPEAT',
      reason: 'unknown-completion',
    })
    expect(String(error)).not.toContain('busy')
  })

  it('reports a refused repeat', async () => {
    const { work } = replying(ok('done'))
    const pipeline = repeat({ times: 2 })
    const error = errorOf(
      await executeResult(work, { pipeline, retryable: isBusy, semantics: nonIdempotent() }),
    )
    expect(error).toMatchObject({ reason: 'prior-completion', lastErr: undefined })
    if (!(error instanceof UnsafeToRepeatError)) throw new Error('Expected a refusal')
    expect(UnsafeRepetitionError.is(error.cause)).toBe(true)
  })

  it('lets the outermost retry that decided name the ending', async () => {
    // An attempt left running makes the outer retry unsafe after the inner one ran out.
    const linger = definePolicy({
      name: 'linger',
      requiresSemantics: true,
      async wrap(context, next) {
        const outcome = await next()
        if (context.operation.semantics.kind === 'idempotent') void next({ attemptType: 'linger' })
        return outcome
      },
    })
    let calls = 0
    const error = errorOf(
      await executeResult(
        () => {
          calls += 1
          return calls === 1 ? err('busy') : never()
        },
        {
          pipeline: compose(twice, linger, retry({ maxAttempts: 1 })),
          retryable: isBusy,
          semantics: idempotent(),
        },
      ),
    )
    expect(error).toMatchObject({ reason: 'unsafe-overlap', lastErr: { error: 'busy' } })
    const { work } = replying(err('busy'), err('busy'), err('busy'), err('busy'))
    expect(
      ExhaustedError.is(
        errorOf(
          await executeResult(work, {
            pipeline: compose(twice, twice),
            retryable: isBusy,
            semantics,
          }),
        ),
      ),
    ).toBe(true)
  })
})

describe('running out of time', () => {
  it('reports the last err for a deadline during backoff', async () => {
    const time = createVirtualClock()
    const { work } = replying(err('busy 1'), err('busy 2'))
    const pipeline = compose(deadline('30ms'), retry({ schedule: fixed('20ms'), maxAttempts: 9 }))
    const result = executeResult(work, {
      pipeline,
      retryable: isBusy,
      semantics,
      runtime: runtimeOf(time),
    })
    await time.advanceByAsync(Duration.milliseconds(20))
    await time.advanceByAsync(Duration.milliseconds(10))
    const error = errorOf(await result)
    expect(TimedOutError.is(error) && error.lastErr).toEqual({ error: 'busy 2' })
    if (!(error instanceof TimedOutError)) throw new Error('Expected a timeout')
    expect(DeadlineExceededError.is(error.cause)).toBe(true)
    expect(error.code).toBe('ERR_RESULT_TIMED_OUT')
    expect(String(error)).not.toContain('busy')
  })

  it('keeps the last err when a later attempt times out', async () => {
    const time = createVirtualClock()
    let calls = 0
    const result = executeResult(
      () => {
        calls += 1
        return calls === 1 ? err('busy') : never()
      },
      {
        pipeline: compose(twice, timeout('10ms')),
        retryable: isBusy,
        semantics,
        runtime: runtimeOf(time),
      },
    )
    await time.advanceByAsync(Duration.milliseconds(10))
    const error = errorOf(await result)
    expect(TimedOutError.is(error) && error.lastErr).toEqual({ error: 'busy' })
  })

  it('has no last err if none arrived, and ignores one from an abandoned attempt', async () => {
    const time = createVirtualClock()
    const asked: string[] = []
    let calls = 0
    const result = executeResult(
      ({ signal }) => {
        calls += 1
        if (calls > 1) return never()
        // Work commonly turns the abort of an attempt into an err.
        return new Promise<Reply>((resolve) => {
          signal.addEventListener('abort', () => resolve(err('busy: aborted')))
        })
      },
      {
        pipeline: compose(twice, timeout('10ms')),
        retryable: (error) => asked.push(error) > 0,
        semantics,
        runtime: runtimeOf(time),
      },
    )
    await time.advanceByAsync(Duration.milliseconds(10))
    await time.advanceByAsync(Duration.milliseconds(10))
    const error = errorOf(await result)
    expect(TimedOutError.is(error)).toBe(true)
    expect(error).toMatchObject({ lastErr: undefined })
    expect({ calls, asked }).toEqual({ calls: 2, asked: [] })
  })

  it('returns a late err that a policy chose to wait for', async () => {
    const time = createVirtualClock()
    const late: Reply = err('late')
    const patient = definePolicy({
      name: 'patient',
      async wrap(_context, next) {
        const outcome = await next()
        return (await next.waitForOutstanding()) ?? outcome
      },
    })
    const result = executeResult(
      () =>
        new Promise<Reply>((resolve) => {
          time.schedule(Duration.milliseconds(30), () => resolve(late))
        }),
      {
        pipeline: compose(patient, timeout('10ms')),
        retryable: isBusy,
        runtime: runtimeOf(time),
      },
    )
    await time.advanceByAsync(Duration.milliseconds(30))
    expect(await result).toBe(late)
  })

  it('tells an err of undefined from no err', async () => {
    const error = errorOf(
      await executeResult(() => err(undefined), {
        pipeline: twice,
        retryable: () => true,
        semantics,
      }),
    )
    expect(ExhaustedError.is(error) && error.lastErr).toEqual({ error: undefined })
  })

  it('keeps concurrent operations apart', async () => {
    const run = (name: string) => {
      const { work } = replying(err(`busy ${name} 1`), err(`busy ${name} 2`))
      return executeResult(
        async () => {
          await Promise.resolve()
          return work()
        },
        { pipeline: twice, retryable: isBusy, semantics },
      )
    }
    const errors = (await Promise.all([run('a'), run('b')])).map(errorOf)
    expect(errors).toMatchObject([
      { lastErr: { error: 'busy a 2' } },
      { lastErr: { error: 'busy b 2' } },
    ])
  })
})

describe('rejecting', () => {
  it('rejects with the original reason for cancellation', async () => {
    const reason = new Error('shutdown')
    const controller = new AbortController()
    const result = executeResult(never, {
      pipeline: timeout('1s'),
      retryable: isBusy,
      signal: controller.signal,
    })
    controller.abort(reason)
    expect(await rejectionOf(result)).toBe(reason)
  })

  it('rejects with what the work or a policy throws', async () => {
    const thrown = new DeadlineExceededError()
    const bug = new Error('bug')
    const cases: readonly (readonly [Policy, readonly (Reply | Error)[], Error])[] = [
      [twice, [thrown, thrown], thrown],
      [twice, [err('busy'), bug], bug],
      [retry({ maxAttempts: 1, exhaustion: () => bug }), [new Error('offline')], bug],
      [
        retry({
          maxAttempts: 1,
          exhaustion: () => {
            throw bug
          },
        }),
        [err('busy')],
        bug,
      ],
      [
        fallback(() => {
          throw bug
        }),
        [err('missing')],
        bug,
      ],
    ]
    for (const [pipeline, replies, expected] of cases) {
      const { work } = replying(...replies)
      expect(
        await rejectionOf(executeResult(work, { pipeline, retryable: isBusy, semantics })),
      ).toBe(expected)
    }
  })

  it('rejects when a fallback rethrows the exhausted polling of another operation', async () => {
    const other = new PollingExhaustedError({
      lastValue: 1,
      observations: 1,
      elapsed: Duration.zero,
    })
    const pipeline = fallback(() => Promise.reject(other))
    const { work } = replying(err('missing'))
    expect(await rejectionOf(executeResult(work, { pipeline, retryable: isBusy }))).toBe(other)
  })

  it('rejects when a handler replaces an exception from a policy', async () => {
    const supplied = new Error('gave up')
    const pipeline = compose(
      retry({ maxAttempts: 1, when: () => true, exhaustion: () => supplied }),
      fallback(
        () => {
          throw new Error('bug')
        },
        { when: () => Promise.reject(new Error('bug')) },
      ),
    )
    const { work } = replying(err('busy'))
    expect(await rejectionOf(executeResult(work, { pipeline, retryable: isBusy, semantics }))).toBe(
      supplied,
    )
  })

  it('rejects for any other reason a policy gives', async () => {
    const full = new RejectionError('full')
    const pipeline = definePolicy({ name: 'gate', wrap: () => Promise.resolve(rejected(full)) })
    expect(await rejectionOf(executeResult(never, { pipeline, retryable: isBusy }))).toBe(full)
  })

  it('ends the operation when retryable throws, whatever the policies would do', async () => {
    const pipeline = compose(fallback('cached'), retry({ when: () => true, schedule: immediate() }))
    for (const bug of [new Error('bug'), undefined]) {
      const script = replying(err('busy'))
      const result = executeResult(script.work, {
        pipeline,
        semantics,
        retryable: () => {
          throw bug
        },
      })
      expect(await rejectionOf(result)).toBe(bug)
      expect(script.calls).toBe(1)
    }
  })

  it('rejects invalid options before calling the work', async () => {
    const script = replying()
    const { work } = script
    // @ts-expect-error JavaScript callers can omit it.
    expect(await rejectionOf(executeResult(work, { pipeline: timeout('1s') }))).toBeInstanceOf(
      TypeError,
    )
    expect(
      // @ts-expect-error Retry needs semantics.
      await rejectionOf(executeResult(work, { pipeline: twice, retryable: isBusy })),
    ).toBeInstanceOf(TypeError)
    expect(script.calls).toBe(0)
  })
})

describe('policies treat an err as a failure', () => {
  const run = (pipeline: ReturnType<typeof fallback<string>>, reply: Reply) =>
    executeResult(() => reply, { pipeline, retryable: isBusy })

  it('replaces an err with a fallback unless when excludes it', async () => {
    const missing: Reply = err('missing')
    const cached = await run(fallback('cached'), missing)
    expect(cached.isOk() && cached.value).toBe('cached')
    const selective = fallback('cached', {
      when: (outcome) =>
        outcome.kind === 'failure' &&
        !(ResultError.is(outcome.error) && outcome.error.error === 'missing'),
    })
    expect(await run(selective, missing)).toBe(missing)
    const other = await run(selective, err('broken'))
    expect(other.isOk() && other.value).toBe('cached')
  })

  it('ends repeat and poll', async () => {
    const missing: Reply = err('missing')
    for (const pipeline of [repeat({ times: 3 }), poll({ until: () => false, interval: '0ms' })]) {
      const script = replying(ok('first'), missing)
      expect(await executeResult(script.work, { pipeline, retryable: isBusy, semantics })).toBe(
        missing,
      )
      expect(script.calls).toBe(2)
    }
  })

  it('lets retry replace the decision about an err', async () => {
    const script = replying(err('missing'), ok('found'))
    const pipeline = retry({ when: ({ kind }) => kind === 'failure', schedule: immediate() })
    const result = await executeResult(script.work, { pipeline, retryable: isBusy, semantics })
    expect(result.isOk() && result.value).toBe('found')
  })
})

it('keeps the classifiers and observers of the caller', async () => {
  const events: string[] = []
  const seen: unknown[] = []
  const { work } = replying(err('busy'), ok('ready'))
  await executeResult(work, {
    pipeline: twice,
    retryable: isBusy,
    semantics,
    observers: [{ types: ['attempt.settled'], onEvent: (event) => void events.push(event.type) }],
    classifiers: [
      (outcome) => {
        seen.push(outcome.kind)
        return { retryability: 'non-retryable' }
      },
    ],
  })
  expect(events).toEqual(['attempt.settled', 'attempt.settled'])
  expect(seen).toContain('failure')
})
