import { Singleflight, type WaitOptions } from '@resiliencejs/sync'
import type { Customer, LoadCustomer } from './customer.ts'

/** Keeps customers, and sends one request for each that is missing. */
export class CustomerCache {
  readonly #customers = new Map<string, Customer>()
  readonly #refreshes = new Singleflight<string, Customer>()
  readonly #load: LoadCustomer

  constructor(load: LoadCustomer) {
    this.#load = load
  }

  async get(id: string, options?: WaitOptions): Promise<Customer> {
    const cached = this.#customers.get(id)
    if (cached !== undefined) return cached
    return this.#refreshes.run(
      id,
      async ({ signal }) => {
        const customer = await this.#load(id, signal)
        this.#customers.set(id, customer)
        return customer
      },
      options,
    )
  }

  /** The next read loads the customer again. */
  forget(id: string): void {
    this.#customers.delete(id)
  }
}
