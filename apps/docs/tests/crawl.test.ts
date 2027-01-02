import { expect, it } from 'vitest'
import { crawl } from './crawl.ts'

it('names the page to edit for a broken link and a broken anchor', async () => {
  const pages: Record<string, string> = {
    '/': '<a class="x" href="/guide#missing">Guide</a> <a href="/gone">Gone</a>',
    '/guide': '<h2 id="present">Here</h2> <a href="#present">Here</a>',
  }
  const { problems, pages: found } = await crawl((path) =>
    Promise.resolve(
      new Response(pages[path] ?? '', {
        status: path in pages ? 200 : 404,
        headers: { 'content-type': 'text/html' },
      }),
    ),
  )
  expect(problems).toEqual([
    '/ links to /gone, which answers 404',
    '/ links to /guide#missing, but no heading there has that anchor',
  ])
  expect(found.map(({ path }) => path)).toEqual(['/', '/guide'])
})
