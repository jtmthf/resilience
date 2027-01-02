export interface Customer {
  readonly id: string
  readonly name: string
}

export async function fetchCustomer(id: string, signal?: AbortSignal): Promise<Customer> {
  const response = await fetch(`https://api.example.com/customers/${id}`, { signal })
  if (!response.ok) throw new Error(`The server answered ${response.status}`)
  return response.json()
}
