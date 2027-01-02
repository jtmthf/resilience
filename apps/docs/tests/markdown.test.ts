import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { findLeakedJsx } from '../src/lib/leaked-jsx.ts'
import { crawl, type CrawledPage } from './crawl.ts'
import { serveBuild, type Site } from './serve.ts'

let site: Site
let pages: readonly CrawledPage[]
const get = (path: string, accept?: string): Promise<Response> =>
  fetch(site.origin + path, { headers: accept === undefined ? {} : { accept } })
const read = async (path: string): Promise<string> => {
  const response = await get(path)
  expect([path, response.status]).toEqual([path, 200])
  return response.text()
}
const markdownOf = (path: string): string => (path === '/' ? '/index.md' : `${path}.md`)

beforeAll(async () => {
  site = await serveBuild()
  pages = (await crawl(get)).pages
})
afterAll(() => site?.stop())

const browser = 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8'

it.each([
  [undefined, 'text/html'],
  [browser, 'text/html'],
  ['*/*', 'text/html'],
  ['text/markdown', 'text/markdown'],
  ['text/markdown, */*;q=0.1', 'text/markdown'],
  ['text/markdown;q=0.5, text/html', 'text/html'],
  ['text/html;q=0.5, text/markdown', 'text/markdown'],
  ['text/markdown;q=0', 'text/html'],
  ['text/html, text/plain', 'text/html'],
  ['text/plain, text/markdown;q=0.5, text/html;q=0.8', 'text/html'],
])('answers Accept: %s with %s', async (accept, type) => {
  for (const path of ['/', '/reference/timeout']) {
    const response = await get(path, accept)
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toContain(type)
    // `next start` replaces this header on prerendered HTML. Check that on a preview deployment.
    if (type !== 'text/markdown') continue
    expect(response.headers.get('vary')?.toLowerCase().split(/,\s*/)).toContain('accept')
  }
})

it.each([
  ['HTML first', [browser, 'text/markdown', browser, 'text/markdown']],
  ['Markdown first', ['text/markdown', browser, 'text/markdown', browser]],
])('keeps both forms apart with %s', async (_order, accepts) => {
  for (const accept of accepts) {
    const body = await (await get('/guides/refresh-a-cache-once', accept)).text()
    expect(body.startsWith('<!DOCTYPE html>')).toBe(accept === browser)
  }
})

it('keeps the form through a redirect', async () => {
  const response = await get('/reference/timeout/', 'text/markdown')
  expect(new URL(response.url).pathname).toBe('/reference/timeout')
  expect(response.headers.get('content-type')).toContain('text/markdown')
})

const textOf = (html: string): string =>
  html
    .replace(/<[^>]+>/g, '')
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&quot;', '"')
    .replace(/&#x27;|&#39;/g, "'")
    .replaceAll('&amp;', '&')
// Backticks mark code in Markdown, and the HTML has elements instead.
const squash = (text: string): string => text.replace(/[\s`]+/g, '')

it('keeps every heading, example, warning and recorded event of every page', async () => {
  for (const { path, html } of pages) {
    const markdown = squash(await read(markdownOf(path)))
    const [, main = ''] = html.split(path === '/' ? 'class="example' : 'class="prose')
    const parts = [
      ...main.matchAll(/<h[23][^>]*id="(?!toc)[^>]*>(.*?)<\/h[23]>/gs),
      ...main.matchAll(/<pre[^>]*>(.*?)<\/pre>/gs),
      ...main.matchAll(/<li><strong>.*?<\/strong> <span>(.*?)<\/span>/gs),
    ].map(([, part = '']) =>
      squash(textOf(part.replace(/<button[^>]*aria-live.*?<\/button>/gs, ''))),
    )
    for (const part of parts.filter((text) => text !== '')) {
      expect([path, part, markdown.includes(part)]).toEqual([path, part, true])
    }
  }
})

it('keeps every note and warning of every page, and says which it is', async () => {
  let warnings = 0
  for (const { path, html } of pages) {
    const markdown = squash(
      (await read(markdownOf(path)))
        .replace(/^> ?/gm, '')
        // The text of a link, without its address.
        .replace(/\[([^\]\n]+)\]\([^)\n]*\)/g, '$1'),
    )
    for (const [, kind = '', text = ''] of html.matchAll(/data-note="(\w+)"[^>]*>(.*?)<\/p>/gs)) {
      if (kind === 'Warning') warnings += 1
      expect(markdown).toContain(squash(`**${kind}:** ${textOf(text)}`))
    }
  }
  expect(warnings).toBeGreaterThanOrEqual(3)
})

it('has no page at /index in either form', async () => {
  for (const accept of [browser, 'text/markdown'])
    expect((await get('/index', accept)).status).toBe(404)
})

describe('the indexes', () => {
  const links = (text: string): string[] =>
    [...text.matchAll(/\]\((https?:[^)]+)\)/g)].map(([, url = '']) => url)

  it('lead from llms.txt to the Markdown of every page, once each and with a description', async () => {
    const index = await read('/llms.txt')
    const listed = links(index).map((url) => new URL(url).pathname)
    expect(new Set(listed).size).toBe(listed.length)
    const expected = pages
      .map(({ path }) => markdownOf(path))
      .filter((path) => path !== '/index.md')
    expect(listed.filter((path) => path.endsWith('.md')).sort()).toEqual(
      expect.arrayContaining(expected.sort()),
    )
    for (const path of listed) expect((await get(path)).status).toBe(200)
    for (const line of index.split('\n').filter((text) => text.includes('.md)'))) {
      expect(line).toMatch(/\): .{20,}/)
    }
  })

  it('put a section into its bundle, and everything into the full text', async () => {
    const guide = '# Refresh a cache once'
    const reference = '# Singleflight'
    const guides = await read('/guides/llms-full.txt')
    expect(guides).toContain(guide)
    expect(guides).not.toContain(reference)
    const everything = await read('/llms-full.txt')
    for (const text of [guides, everything, await read('/llms.txt')]) {
      expect(text).toMatch(/^- @resiliencejs\/policies \d+\.\d+\.\d+$/m)
    }
    // A link within a page still leads there from a bundle.
    expect(everything).not.toMatch(/\]\([#/]/)
    expect(everything).toContain(guide)
    expect(everything).toContain(reference)
    for (const { path } of pages)
      expect(everything).toContain(`Source: `.concat(new URL(path, 'http://localhost:3000').href))
  })
})

describe('leaked JSX', () => {
  it('is found in prose', () => {
    expect(findLeakedJsx('Text\n\n<Tabs items="a">\n')).toBe('<Tabs>')
  })
  it('is allowed in code', () => {
    expect(findLeakedJsx('`Map<Key, Value>`\n\n```tsx\n<Tabs />\n```\n')).toBeUndefined()
  })
})
