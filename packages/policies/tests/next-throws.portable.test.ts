import { expect, it } from '@fixture/test-runner'
import {
  allErrors,
  custom,
  policy,
  RejectedError,
  RepeatPreventedError,
  retry,
  timeout,
  TimeoutError,
} from '@resiliencejs/policies/next'
import { inOrders } from './in-orders.js'
import { payment } from './payment.js'
import { caught, withVirtualTime } from './virtual-time.js'

class CatalogError extends Error {
  readonly reasons: unknown[] = []
}

const collected = (soFar: CatalogError | undefined, error: unknown): CatalogError => {
  const all = soFar ?? new CatalogError('The catalog is down')
  all.reasons.push(error)
  return all
}

/** Fails at once, with the next of these errors on each run. */
function failingWith(...errors: readonly unknown[]): () => never {
  let calls = 0
  return () => {
    calls += 1
    throw errors[calls - 1]
  }
}

async function aggregateOf(result: Promise<unknown>): Promise<AggregateError> {
  const error = await caught(result)
  if (!(error instanceof AggregateError)) throw new Error('Expected an aggregate')
  return error
}

const errors = [new Error('first'), 'second', new Error('third')] as const

it.each(inOrders)(
  'replaces a custom exhaustion handler: throws exactly what the errors were reduced to, %s',
  async (_, listOf) => {
    const seen: unknown[] = []
    const results = ['one', undefined, { code: 'DOWN' }]
    const throws = (soFar: unknown, error: unknown) => {
      seen.push([soFar, error])
      return results[seen.length - 1]
    }
    const list = listOf(timeout('1m'), retry({ delay: '0s', throws }), timeout('1m'))
    expect(await caught(list.run(failingWith(...errors)))).toBe(results[2])
    expect(seen).toEqual([
      [undefined, errors[0]],
      ['one', errors[1]],
      [undefined, errors[2]],
    ])
  },
)

it.each(inOrders)('replaces aggregateErrors: throws all errors in order, %s', async (_, listOf) => {
  const list = listOf(timeout('1m'), retry({ delay: '0s', throws: allErrors() }), timeout('1m'))
  const error = await aggregateOf(list.run(failingWith(...errors)))
  expect(error.errors).toEqual(errors)
  expect(error.errors[0]).toBe(errors[0])
  expect(error.cause).toBe(errors[2])
  expect(error.message).toBe('Every try failed')
  // As in an error that was created with its cause.
  expect(Object.keys(error)).toEqual([])
})

it('keeps only the latest errors on request', async () => {
  for (const [keep, kept] of [
    [1, ['third']],
    [2, ['second', 'third']],
    [3, ['first', 'second', 'third']],
    [9, ['first', 'second', 'third']],
  ] as const) {
    const list = retry({ delay: '0s', throws: allErrors({ keep }) })
    const error = await aggregateOf(list.run(failingWith('first', 'second', 'third')))
    expect(error.errors).toEqual(kept)
    expect(error.cause).toBe('third')
  }
})

it('refuses to keep a number of errors that it cannot count to', () => {
  for (const keep of [0, -1, 1.5, Number.NaN, -Infinity]) {
    expect(() => allErrors({ keep })).toThrow(RangeError)
  }
})

it('never shares errors between calls, also not through one reducer in two policies', () =>
  withVirtualTime(async (time) => {
    const throws = allErrors()
    const first = retry({ delay: '1s', throws })
    const second = retry({ retries: 1, delay: '1s', throws })
    const calls = [
      aggregateOf(first.run(failingWith(1, 2, 3))),
      aggregateOf(first.run(failingWith(4, 5, 6))),
      aggregateOf(second.run(failingWith(7, 8))),
    ]
    await time.advance(2_000)
    calls.push(aggregateOf(second.run(failingWith(9, 10))))
    await time.advance(1_000)
    const all = await Promise.all(calls)
    expect(all.map((error): unknown => error.errors)).toEqual([
      [1, 2, 3],
      [4, 5, 6],
      [7, 8],
      [9, 10],
    ])
  }))

it('gives every retry in a list only the errors that reach it', async () => {
  const again = retry({ retries: 1, delay: '0s', throws: allErrors() })
  const error = await aggregateOf(policy(again, again).run(failingWith(1, 2, 3, 4)))
  expect(error.errors.map((inner: AggregateError): unknown => inner.errors)).toEqual([
    [1, 2],
    [3, 4],
  ])
})

it('decides and waits by the error of the try, not by what it was reduced to', async () => {
  const asked: unknown[] = []
  const list = retry({
    delay(error) {
      asked.push(error)
      return '0s'
    },
    shouldRetry: (error) => asked.push(error) > 0,
    throws: () => 'reduced',
  })
  expect(await caught(list.run(failingWith(1, 2, 3)))).toBe('reduced')
  expect(asked).toEqual([1, 1, 2, 2])
})

it('reduces the errors whatever ends the retries', async () => {
  const refusal = new RejectedError()
  const permanent = retry({ shouldRetry: () => false, throws: collected })
  expect(await caught(permanent.run(failingWith('gone')))).toMatchObject({ reasons: ['gone'] })
  const list = retry({ delay: '0s', throws: collected })
  const refused = await caught(list.run(failingWith('busy', refusal)))
  expect(refused).toMatchObject({ reasons: ['busy', refusal] })
  const once = await caught(list.run(failingWith('busy'), { retry: false }))
  expect(once).toMatchObject({ reasons: ['busy'] })
  const repeating = policy(
    list,
    custom((next) => next().catch(() => next())),
  )
  const prevented = await caught(repeating.run(failingWith('busy'), { retry: false }))
  const [reason] = prevented instanceof CatalogError ? prevented.reasons : []
  expect(RepeatPreventedError.is(reason)).toBe(true)
})

it('throws nothing if a try succeeds', async () => {
  let calls = 0
  const list = retry({ delay: '0s', throws: allErrors() })
  const result = list.run(() => {
    calls += 1
    if (calls < 3) throw new Error('down')
    return calls
  })
  expect(await result).toBe(3)
})

it.each(['while it waits', 'while it is asked', 'while work runs'])(
  'gives a caller who leaves their own reason %s',
  (moment) =>
    withVirtualTime(async (time) => {
      const controller = new AbortController()
      const seen: unknown[] = []
      const list = policy(
        custom((next) => next()),
        retry({
          delay: '1s',
          shouldRetry: () => moment !== 'while it is asked' || time.sleep(500, true),
          throws: (_, error) => {
            seen.push(error)
            return 'reduced'
          },
        }),
      )
      const work = async ({ signal }: { readonly signal: AbortSignal }) => {
        if (moment === 'while work runs') {
          await time.sleep(500, undefined)
          signal.throwIfAborted()
        }
        throw new Error('down')
      }
      const call = list.run(work, { signal: controller.signal })
      const error = caught(call)
      await time.advance(100)
      controller.abort('left')
      expect(await error).toBe('left')
      await time.advance(5_000)
      expect(seen.length).toBe(moment === 'while work runs' ? 0 : 1)
    }),
)

it('leaves the error of a timeout around it alone, whose cause is the last failure', () =>
  withVirtualTime(async (time) => {
    const list = policy(timeout('5s'), retry({ delay: '4s', throws: allErrors() }))
    const error = caught(list.run(failingWith('first', 'second')))
    await time.advance(5_000)
    const reason = await error
    expect(TimeoutError.is(reason)).toBe(true)
    expect(reason).toMatchObject({ cause: 'second' })
  }))

it('counts a try that timed out once, and waits for its late success first', () =>
  withVirtualTime(async (time) => {
    const list = policy(retry({ delay: '1s', throws: allErrors() }), timeout('2s'))
    const late = { takes: 2_500, fails: true }
    const error = aggregateOf(list.run(payment(time, [late, late, late]).work))
    const result = list.run(payment(time, [{ takes: 4_500 }, { takes: 9_000 }]).work)
    await time.advance(20_000)
    expect((await error).errors.map((each) => TimeoutError.is(each))).toEqual([true, true, true])
    expect(await result).toBe('paid by 1')
  }))

it('has stopped with how the last try ended, or with a late success', () =>
  withVirtualTime(async (time) => {
    const list = policy(retry({ retries: 1, delay: '0s', throws: allErrors() }), timeout('1s'))
    const failed = list
      .wrap(
        payment(time, [
          { takes: 3_000, fails: true },
          { takes: 2_000, fails: true },
        ]).work,
      )
      .start()
    const late = list.wrap(payment(time, [{ takes: 3_000 }, { takes: 9_000 }]).work).start()
    await time.advance(2_000)
    await aggregateOf(failed.result)
    await aggregateOf(late.result)
    await time.advance(20_000)
    expect(await failed.stopped).toMatchObject({ reason: { message: 'declined 2' } })
    expect(await late.stopped).toEqual({ status: 'fulfilled', value: 'paid by 1' })
  }))

it('lets a retry around it use a late success', () =>
  withVirtualTime(async (time) => {
    const inner = retry({ retries: 0, throws: allErrors() })
    const { starts, work } = payment(time, [{ takes: 3_000 }])
    const result = policy(retry({ delay: '1m' }), inner, timeout('1s')).run(work)
    await time.advance(3_000)
    expect(await result).toBe('paid by 1')
    expect(starts).toEqual([0])
  }))

it('gives the caller the error when throws itself throws', async () => {
  const mistake = new TypeError('mistake')
  let calls = 0
  const call = retry({
    delay: '0s',
    throws: () => {
      throw mistake
    },
  })
    .wrap(() => {
      calls += 1
      throw new Error('down')
    })
    .start()
  expect(await caught(call.result)).toBe(mistake)
  expect(await call.stopped).toEqual({ status: 'rejected', reason: mistake })
  expect(calls).toBe(1)
})
