import type { CustomerCache } from './customer-cache.ts'

/** Stops waiting when the visitor closes the page. Other visitors keep their own wait. */
export async function showCustomer(cache: CustomerCache, request: Request): Promise<Response> {
  const customer = await cache.get('42', { signal: request.signal })
  return new Response(`Hello, ${customer.name}`)
}
