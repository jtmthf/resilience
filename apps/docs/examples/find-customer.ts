import { fallback, policy, timeout, TimeoutError } from '@resiliencejs/policies/next'
import { fetchCustomer } from './customers.ts'

const lookup = policy(
  fallback((error) => {
    if (TimeoutError.is(error)) return null
    throw error
  }),
  timeout('1s'),
)

export const findCustomer = lookup.wrap(({ signal }, id: string) => fetchCustomer(id, signal))
