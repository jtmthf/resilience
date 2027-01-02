export interface CrawledPage {
  readonly path: string
  readonly html: string
}

export interface Crawl {
  readonly pages: readonly CrawledPage[]
  /** Each names the page to edit and what is wrong with its link. */
  readonly problems: readonly string[]
}

type Get = (path: string) => Promise<Pick<Response, 'status' | 'headers' | 'text'>>

const attribute = (html: string, name: string): string[] =>
  [...html.matchAll(new RegExp(`<[a-z][^>]*?\\s${name}="([^"]*)"`, 'g'))].map(([, value = '']) =>
    value.replaceAll('&amp;', '&'),
  )

/**
 * Follows every link within the site from the homepage, as a reader without JavaScript would. Link
 * checkers for MDX miss links that components render, and pages that nothing links to.
 */
export async function crawl(get: Get): Promise<Crawl> {
  const visited = new Map<string, CrawledPage | 'other'>()
  const problems: string[] = []
  const anchors: { from: string; to: string; id: string }[] = []
  const queue = [{ from: 'the crawler', to: '/' }]
  for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
    const { from, to } = next
    if (visited.has(to)) continue
    const response = await get(to)
    if (response.status !== 200) {
      problems.push(`${from} links to ${to}, which answers ${response.status}`)
      visited.set(to, 'other')
      continue
    }
    const html = await response.text()
    if (!response.headers.get('content-type')?.includes('text/html')) {
      visited.set(to, 'other')
      continue
    }
    visited.set(to, { path: to, html })
    const links = [...html.matchAll(/<a\s[^>]*?href="([^"]*)"/g)].map(([, href = '']) => href)
    for (const href of links) {
      const url = new URL(href.replaceAll('&amp;', '&'), `http://site.test${to}`)
      if (url.host !== 'site.test') continue
      if (url.hash)
        anchors.push({ from: to, to: url.pathname, id: decodeURIComponent(url.hash.slice(1)) })
      queue.push({ from: to, to: url.pathname })
    }
  }
  for (const { from, to, id } of anchors) {
    const target = visited.get(to)
    if (target === undefined || target === 'other') continue
    if (!attribute(target.html, 'id').includes(id)) {
      problems.push(`${from} links to ${to}#${id}, but no heading there has that anchor`)
    }
  }
  return {
    pages: [...visited.values()].filter((page) => page !== 'other'),
    problems: [...new Set(problems)],
  }
}
