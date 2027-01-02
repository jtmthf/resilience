import { allErrors, policy, retry, timeout, TimeoutError } from '@resiliencejs/policies/next'
import type { Deadline } from '@resiliencejs/time'
import { fetchCustomer, type Customer } from './customers.ts'

export async function readWithin(): Promise<Customer> {
  // #region timeout
  const customer = await timeout('2s').run(({ signal }) => fetchCustomer('42', signal))
  // #endregion
  return customer
}

export async function customerInTime(): Promise<Customer | undefined> {
  // #region handle
  try {
    return await timeout('2s').run(({ signal }) => fetchCustomer('42', signal))
  } catch (error) {
    if (TimeoutError.is(error)) return undefined
    throw error
  }
  // #endregion
}

export function within(deadline: Deadline) {
  // #region deadline
  const limit = timeout(() => deadline.remaining())
  // #endregion
  return limit
}

export async function outlast(
  buildReport: () => Promise<string>,
  reply: (text: string) => void,
): Promise<PromiseSettledResult<string>> {
  // #region outlast
  const report = timeout('2s').wrap(() => buildReport())
  const call = report.start()

  // Your caller gets an answer within two seconds.
  reply(await call.result.catch(() => 'Still working on it'))

  // The report itself can take longer.
  const end = await call.stopped
  // #endregion
  return end
}

export class NotFoundError extends Error {}

export function patient() {
  // #region retry
  const read = retry({
    retries: 4,
    delay: '250ms',
    shouldRetry: (error) => !(error instanceof NotFoundError),
  })
  // #endregion
  return read
}

export function unhurried() {
  // #region no-overlap
  const booking = policy(timeout('30s'), retry({ overlap: false }), timeout('5s'))
  // #endregion
  return booking
}

export class StockUnknownError extends Error {}

export function explained() {
  // #region throws
  const readStock = retry({
    throws: (_, error) => new StockUnknownError('Could not check the stock', { cause: error }),
  })
  const importFile = retry({ throws: allErrors() })
  // #endregion
  return { readStock, importFile }
}

export function shared() {
  // #region shared
  const customers = policy(timeout('5s'), retry(), timeout('2s'))

  // The same limits, and a shorter one for each try.
  const search = policy(customers, timeout('500ms'))
  // #endregion
  return { customers, search }
}

export async function runOnce(createOrder: () => Promise<string>): Promise<string> {
  const { customers } = shared()
  // #region once
  const order = await customers.run(() => createOrder(), { retry: false })
  // #endregion
  return order
}
