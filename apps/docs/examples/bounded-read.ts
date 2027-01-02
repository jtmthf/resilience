import { timeout, TimeoutError } from '@resiliencejs/policies/next'

/** Reads a customer's name, and gives up after two seconds. */
export const readName = timeout('2s').wrap(async ({ signal }, url: string): Promise<string> => {
  const response = await fetch(url, { signal })
  // Fetch fulfills on HTTP errors, so turn them into failures.
  if (!response.ok) throw new Error(`The customer service answered ${response.status}`)
  return response.text()
})

export async function greet(url: string): Promise<string> {
  try {
    return `Hello, ${await readName(url)}`
  } catch (error) {
    if (TimeoutError.is(error)) return 'Hello'
    throw error
  }
}
