import { timeout } from '@resiliencejs/policies/next'

export function readText(url: string): Promise<string> {
  return timeout('2s').run(async ({ signal }) => {
    const response = await fetch(url, { signal })
    return response.text()
  })
}
