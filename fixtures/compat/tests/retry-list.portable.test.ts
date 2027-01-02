import { expect, it } from '@fixture/test-runner'
import { policy, retry, timeout, TimeoutError } from '@resiliencejs/policies/next'
import {
  bookingFrom,
  HttpError,
  importFrom,
  loadReport,
  nextAddress,
  paymentsFrom,
  reasonFor,
  searchFrom,
  stockFrom,
  StockUnknownError,
} from './retry-list-example.ts'

const caught = (promise: Promise<unknown>) => promise.catch((error: unknown) => error)

it('retries with one import and no setup', async () => {
  let calls = 0
  const report = await loadReport((signal) => {
    calls += 1
    return calls < 3 ? Promise.reject(new Error('down')) : Promise.resolve(`${signal.aborted}`)
  })
  expect([report, calls]).toEqual(['false', 3])
})

it('chooses what to retry and when, and never repeats a charge', async () => {
  const sent: string[] = []
  const answers = [new HttpError(503, '1ms'), new HttpError(500), new HttpError(404)]
  const { find, charge } = paymentsFrom((path) => {
    sent.push(path)
    return Promise.reject(answers[sent.length - 1] ?? new HttpError(503))
  })
  expect(await caught(find('7'))).toMatchObject({ status: 404 })
  expect(sent).toEqual(['/payments/7', '/payments/7', '/payments/7'])
  expect(await caught(charge('7'))).toMatchObject({ status: 503 })
  expect(sent.slice(3)).toEqual(['/payments/7/charge'])
})

it('uses the first answer, even a late one, and cancels the other request', async () => {
  const signals: AbortSignal[] = []
  const first = Promise.withResolvers<string>()
  const search = searchFrom((_, signal) => {
    signals.push(signal)
    if (signals.length === 1) return first.promise
    first.resolve('late')
    return new Promise(() => {})
  }, '50ms')
  expect(await search('tea')).toBe('late')
  expect(signals.map(({ aborted }) => aborted)).toEqual([true, true])
})

it('waits for a slow booking instead of sending another', async () => {
  const sent: string[] = []
  const book = bookingFrom((path) => {
    sent.push(path)
    return new Promise((resolve) => {
      setTimeout(resolve, 100, 'booked')
    })
  }, '1ms')
  expect(await book('7')).toBe('booked')
  expect(sent).toEqual(['/seats/7/book'])
})

it('explains a timeout by what kept failing', async () => {
  const failing = () => Promise.reject(new HttpError(503))
  const list = policy(timeout('50ms'), retry({ delay: '1m' }))
  expect(reasonFor(await caught(list.run(failing)))).toMatchObject({ status: 503 })
  const hung = await caught(list.run(() => new Promise(() => {})))
  expect(TimeoutError.is(hung) && reasonFor(hung) === hung).toBe(true)
})

it('throws an error of the application, or the latest few', async () => {
  const answers = [503, 500, 502].map((status) => new HttpError(status))
  const unknown = await caught(stockFrom(() => Promise.reject(answers.shift()))('tea'))
  expect(unknown instanceof StockUnknownError).toBe(true)
  expect(unknown).toMatchObject({ tries: 3, cause: { status: 502 } })
  let calls = 0
  const failed = await caught(importFrom(() => Promise.reject(new Error(`${(calls += 1)}`)))('a'))
  expect(failed instanceof AggregateError).toBe(true)
  expect(failed).toMatchObject({
    errors: [{ message: '8' }, { message: '9' }, { message: '10' }],
    cause: { message: '10' },
  })
})

it('counts what a step of the application repeats', async () => {
  let calls = 0
  const list = policy(retry({ retries: 2, delay: '0s' }), nextAddress())
  await caught(
    list.run(() => {
      calls += 1
      throw new Error('down')
    }),
  )
  expect(calls).toBe(3)
})
