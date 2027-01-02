import { policy, retry, timeout } from '@resiliencejs/policies/next'
import { fetchCustomer } from './customers.ts'

const resilient = policy(
  timeout('5s'), // For the whole call
  retry(), // Up to two more times
  timeout('2s'), // For each try
)

export const getCustomer = resilient.wrap(({ signal }, id: string) => {
  return fetchCustomer(id, signal)
})
