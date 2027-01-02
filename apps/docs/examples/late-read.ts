import { timeout } from '@resiliencejs/policies/next'
import type { LoadCustomer, Reply } from './customer.ts'

export async function lateRead(loadCustomer: LoadCustomer, reply: Reply) {
  const limit = timeout('2s')
  const read = limit.wrap(({ signal }) => loadCustomer('42', signal))
  const call = read.start()

  // The caller hears within two seconds.
  reply(await call.result.catch(() => 'No answer yet'))

  // The request can take longer to stop.
  return call.stopped
}
