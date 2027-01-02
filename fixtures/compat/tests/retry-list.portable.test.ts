import { expect, it } from '@fixture/test-runner'
import { policy, retry } from '@resiliencejs/policies/next'
import { HttpError, loadReport, nextAddress, paymentsFrom } from './retry-list-example.ts'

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
