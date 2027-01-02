import { timeout } from '@resiliencejs/policies/next'
import type { LoadCustomer } from './customer.ts'

export async function lateRead(loadCustomer: LoadCustomer) {
  const read = timeout('2s').wrap(({ signal }) => loadCustomer('42', signal))
  const call = read.start()

  // The caller hears within two seconds.
  const answer = await call.result.catch(() => 'No answer yet')

  // The request can take longer to stop.
  const end = await call.stopped
  return { answer, end }
}
