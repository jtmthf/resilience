import { Singleflight } from '@resiliencejs/sync'
import { fetchCustomer, type Customer } from './customers.ts'

const flights = new Singleflight<string, Customer>()

export function refreshCustomer(id: string, signal: AbortSignal): Promise<Customer> {
  return flights.run(id, (flight) => fetchCustomer(id, flight.signal), { signal })
}
