import { afterAll, beforeAll, expect, it } from 'vitest'
import { crawl, type CrawledPage } from './crawl.ts'
import { serveBuild, type Site } from './serve.ts'

let preview: Site
let production: Site
let pages: readonly CrawledPage[]

beforeAll(async () => {
  ;[preview, production] = await Promise.all([
    serveBuild({ VERCEL_ENV: 'preview' }),
    serveBuild({ VERCEL_ENV: 'production' }),
  ])
  pages = (await crawl((path) => fetch(production.origin + path))).pages
})
afterAll(() => Promise.all([preview?.stop(), production?.stop()]))

const canonicalOrigin = 'http://localhost:3000'
const meta = (html: string, name: string): string | undefined =>
  new RegExp(`<meta (?:name|property)="${name}" content="([^"]*)"`).exec(html)?.[1]
const canonicalOf = (html: string): string | undefined =>
  /<link rel="canonical" href="([^"]*)"/.exec(html)?.[1]
const titleOf = (html: string): string | undefined => /<title>([^<]*)</.exec(html)?.[1]
const dataOf = (html: string): Record<string, unknown>[] =>
  [...html.matchAll(/<script type="application\/ld\+json">(.*?)<\/script>/gs)].map(
    ([, json = '']) => JSON.parse(json),
  )

it('gives every page its own title, description, address and social card', async () => {
  const unique = (values: (string | undefined)[]): void => {
    expect(values).not.toContain(undefined)
    expect(new Set(values).size).toBe(pages.length)
  }
  unique(pages.map(({ html }) => titleOf(html)))
  unique(pages.map(({ html }) => meta(html, 'description')))
  unique(pages.map(({ html }) => meta(html, 'og:image')))
  for (const { path, html } of pages) {
    expect(new URL(canonicalOf(html) ?? '').href).toBe(new URL(path, canonicalOrigin).href)
    const card = await fetch(production.origin + new URL(meta(html, 'og:image') ?? '').pathname)
    expect([path, card.status, card.headers.get('content-type')]).toEqual([path, 200, 'image/png'])
  }
})

it('lists every page in the sitemap, and nothing else', async () => {
  const xml = await (await fetch(`${production.origin}/sitemap.xml`)).text()
  const listed = [...xml.matchAll(/<loc>([^<]*)<\/loc>/g)].map(
    ([, url = '']) => new URL(url).pathname,
  )
  expect(listed.sort()).toEqual(pages.map(({ path }) => path).sort())
})

it('lets search engines list pages in production, and nothing in a preview', async () => {
  const robots = async (site: Site, path: string): Promise<string | null> =>
    (await fetch(site.origin + path)).headers.get('x-robots-tag')
  for (const path of ['/', '/reference/timeout']) {
    expect(await robots(production, path)).toBeNull()
    expect(await robots(preview, path)).toBe('noindex')
  }
  // Another form of a page is never listed in its place.
  for (const path of ['/reference/timeout.md', '/llms.txt', '/guides/llms-full.txt']) {
    expect(await robots(production, path)).toBe('noindex')
  }
  const response = await fetch(`${production.origin}/reference/timeout.md`)
  expect(response.headers.get('link')).toBe(
    `<${canonicalOrigin}/reference/timeout>; rel="canonical"`,
  )
  expect(await (await fetch(`${production.origin}/robots.txt`)).text()).toContain(
    `Sitemap: ${canonicalOrigin}/sitemap.xml`,
  )
})

it('describes pages with data that readers can also see', () => {
  const typeOf = (path: string): unknown[] => {
    const html = pages.find((page) => page.path === path)?.html ?? ''
    return dataOf(html).map((data) => data['@type'])
  }
  expect(typeOf('/')).toEqual(['WebSite', 'SoftwareSourceCode'])
  expect(typeOf('/guides/refresh-a-cache-once')).toEqual(['TechArticle', 'BreadcrumbList'])
  expect(typeOf('/reference/timeout')).toEqual(['APIReference', 'BreadcrumbList'])
  for (const { html } of pages) {
    const visible = html.replace(/<script.*?<\/script>/gs, '').replace(/<head>.*?<\/head>/s, '')
    for (const data of dataOf(html)) {
      const names = [data['name'], data['headline']].filter((name) => name !== undefined)
      for (const name of names) expect(visible).toContain(name)
    }
  }
})
