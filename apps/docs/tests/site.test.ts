import { globSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { crawl, type Crawl } from './crawl.ts'
import { serveBuild, type Site } from './serve.ts'

let site: Site
let crawled: Crawl
const get = (path: string, accept?: string): Promise<Response> =>
  fetch(site.origin + path, { headers: accept === undefined ? {} : { accept } })

beforeAll(async () => {
  site = await serveBuild()
  crawled = await crawl(get)
})
afterAll(() => site?.stop())

it('reaches every page from the homepage without JavaScript or broken links', () => {
  expect(crawled.problems).toEqual([])
  const content = resolve(import.meta.dirname, '../content')
  const published = globSync('**/*.mdx', { cwd: content }).filter(
    (file) => !/^draft: true$/m.test(readFileSync(resolve(content, file), 'utf8')),
  )
  const addresses = published.map((file) => `/${file.replace(/(^|\/)index\.mdx$|\.mdx$/, '')}`)
  expect(crawled.pages.map(({ path }) => path).sort()).toEqual(addresses.sort())
})

it('introduces the problem before its example on the homepage', async () => {
  const [, html = ''] = (await (await get('/')).text()).split('class="home"')
  const text = html.replace(/<[^>]+>/g, '')
  const order = ['Give slow calls a time limit', 'Get started', 'lateRead', 'The request starts.']
  const positions = order.map((part) => text.indexOf(part))
  expect(positions).not.toContain(-1)
  expect(positions).toEqual(positions.toSorted((left, right) => left - right))
})

it('answers an unknown address with 404 and the pages that exist', async () => {
  const response = await get('/guides/not-a-guide')
  expect(response.status).toBe(404)
  const html = await response.text()
  expect(html).toContain('There is no page here')
  expect(html).toContain('href="/get-started"')
})
