import { Singleflight } from '@resiliencejs/sync'
import { fetchCustomer, type Customer } from './customers.ts'

const cache = new Map<string, Customer>()
const flights = new Singleflight<string, Customer>()

export async function getCustomer(id: string): Promise<Customer> {
  const cached = cache.get(id)
  if (cached) return cached

  return flights.run(id, async () => {
    const customer = await fetchCustomer(id)
    cache.set(id, customer)
    return customer
  })
}
