import { policy, retry, timeout } from '@resiliencejs/policies/next'
import type { Deadline } from '@resiliencejs/time'
import { fetchCustomer, type Customer } from './customers.ts'

export async function readWithin(): Promise<Customer> {
  // #region timeout
  const customer = await timeout('2s').run(({ signal }) => fetchCustomer('42', signal))
  // #endregion
  return customer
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

  // Your caller hears within two seconds.
  reply(await call.result.catch(() => 'Still working on it'))

  // This resolves when the work is really over.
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
