import { timeout } from '@resiliencejs/policies/next'
import type { LoadCustomer } from './customer.ts'

/** Ends each request after two seconds, and still stops early when every waiter has left. */
export function boundedLoad(load: LoadCustomer): LoadCustomer {
  const limit = timeout('2s')
  return (id, signal) => limit.run((work) => load(id, work.signal), { signal })
}
