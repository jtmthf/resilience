export interface Customer {
  readonly id: string
  readonly name: string
}

/** Stands for the client of your own customer service. */
export type LoadCustomer = (id: string, signal: AbortSignal) => Promise<Customer>

/** Stands for whatever answers your own caller. */
export type Reply = (answer: Customer | string) => void
