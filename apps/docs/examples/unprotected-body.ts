import { timeout } from '@resiliencejs/policies/next'

/** Do not copy this. The limit ends with the headers, so the body can take forever. */
export async function unprotectedBody(url: string): Promise<string> {
  const response = await timeout('2s').run(({ signal }) => fetch(url, { signal }))
  return response.text()
}
