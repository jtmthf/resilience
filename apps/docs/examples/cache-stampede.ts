import { fetchCustomer, type Customer } from './customers.ts'

const cache = new Map<string, Customer>()

export async function getCustomer(id: string): Promise<Customer> {
  const cached = cache.get(id)
  if (cached) return cached

  const customer = await fetchCustomer(id)
  cache.set(id, customer)
  return customer
}
