import { afterAll, beforeAll, expect, it } from 'vitest'
import { serveBuild, type Site } from './serve.ts'

let site: Site
beforeAll(async () => {
  site = await serveBuild()
})
afterAll(() => site?.stop())

interface Hit {
  readonly url: string
  readonly type: 'page' | 'heading' | 'text'
  readonly content: string
}
const search = (query: string): Promise<Response> => fetch(`${site.origin}/api/search${query}`)
const find = async (text: string): Promise<Hit[]> =>
  (await search(`?query=${encodeURIComponent(text)}`)).json()

// What readers ask, and the page that has to come first. Add a row with each new guide.
it.each([
  ['timeout', '/reference/timeout'],
  ['Singleflight', '/reference/singleflight'],
  ['TimeoutError', '/reference/timeout'],
  ['TimeoutLimit', '/reference/timeout'],
  ['WrappedFunction', '/reference/timeout'],
  ['WaitOptions', '/reference/singleflight'],
  ['FlightContext', '/reference/singleflight'],
  ['core 0.1.0', '/resources/releases'],
  ['promise timeout', '/reference/timeout'],
  ['slow request', '/get-started'],
  ['cache stampede', '/guides/refresh-a-cache-once'],
  ['deduplicate requests', '/guides/refresh-a-cache-once'],
  ['llms.txt', '/resources/coding-agents'],
])('finds %s', async (query, expected) => {
  const hits = await find(query)
  expect(hits[0]).toMatchObject({ type: 'page', url: expected })
})

it('leads to the heading that matches, with a short excerpt', async () => {
  const hits = await find('abandoned request key stays taken')
  const urls = hits.map(({ url }) => url)
  expect(urls).toContain('/guides/refresh-a-cache-once#when-everyone-leaves')
  const html = await (await fetch(site.origin + '/guides/refresh-a-cache-once')).text()
  expect(html).toContain('id="when-everyone-leaves"')
  for (const { content } of hits) expect(content.length).toBeLessThanOrEqual(300)
})

it('answers a query that matches nothing with an empty list', async () => {
  const response = await search('?query=zzqqxx')
  expect(response.status).toBe(200)
  expect(await response.json()).toEqual([])
})

it.each([
  ['', 'query is required'],
  ['?query=%20', 'query is required'],
  [`?query=${'a'.repeat(101)}`, 'query is longer than 100 characters'],
  ['?query=timeout&limit=0', 'limit must be a whole number from 1 to 20'],
  ['?query=timeout&limit=21', 'limit must be a whole number from 1 to 20'],
  ['?query=timeout&limit=two', 'limit must be a whole number from 1 to 20'],
])('explains what is wrong with %s', async (query, error) => {
  const response = await search(query)
  expect(response.status).toBe(400)
  expect(await response.json()).toEqual({ error })
})

it('returns no more hits than asked for', async () => {
  const response = await search('?query=timeout&limit=2')
  expect((await response.json()).length).toBeLessThanOrEqual(2)
})
