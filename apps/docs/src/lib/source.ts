import { llms, loader } from 'fumadocs-core/source'
import { metaSchema, pageSchema } from 'fumadocs-core/source/schema'
import { defineDocs } from 'fumadocs-mdx/macro'
import { z } from 'zod'
import { markdownComponents } from '@/components/mdx'
import { apiSchema } from './api-schema'
import { findLeakedJsx } from './leaked-jsx'
import { absoluteUrl } from './site'
import { asTargetEntry } from './target-entry'

const docs = defineDocs({
  dir: 'content',
  docs: {
    schema: pageSchema
      .extend({
        title: z.string().min(1),
        // Search results and social cards cut off longer ones.
        description: z.string().min(50).max(160),
        /** Pages that answer the next question, by address. */
        related: z.array(z.string().startsWith('/')).default([]),
        /** What a reference page documents. `pnpm generate` reads its declarations. */
        api: apiSchema.optional(),
        /** A draft has no address, and no index lists it. */
        draft: z.boolean().default(false),
      })
      .strict(),
  },
  meta: { schema: metaSchema.strict() },
})

const { files } = docs.toFumadocsSource()

export const source = loader(
  { files: files.filter((file) => file.type !== 'page' || !file.data.draft) },
  { baseUrl: '/' },
)

export type Page = (typeof source)['$inferPage']

/** Resolves the related pages, so that a moved page fails the build of those that link to it. */
export function relatedPages(page: Page): Page[] {
  return page.data.related.map((url) => {
    const related = source.getPages().find((candidate) => candidate.url === url)
    if (related === undefined) {
      throw new Error(`content/${page.path}: the related page ${url} does not exist`)
    }
    return related
  })
}

/** The same page as its HTML, for readers that do not run JavaScript. */
export async function renderMarkdown({ slugs }: Page): Promise<string> {
  const page = source.getPage(slugs, { props: { components: markdownComponents } })
  if (page === undefined) throw new Error(`No page at /${slugs.join('/')}`)
  const body = await page.data.getText('processed')
  const leaked = findLeakedJsx(body)
  if (leaked !== undefined) {
    throw new Error(
      `content/${page.path}: ${leaked} has no Markdown form. Call asMarkdown() in the component`,
    )
  }
  const related = relatedPages(page).map(
    ({ data, url }) => `- [${data.title}](${absoluteUrl(url)}): ${data.description}`,
  )
  return [
    `# ${page.data.title}`,
    `> ${page.data.description}`,
    `Source: ${absoluteUrl(page.url)}`,
    // A bundle has many pages, so a link needs its full address.
    asTargetEntry(body)
      .trim()
      .replaceAll('](#', `](${absoluteUrl(page.url)}#`)
      .replaceAll('](/', `](${absoluteUrl('/')}`),
    ...(related.length === 0 ? [] : [`## Related pages\n\n${related.join('\n')}`]),
  ].join('\n\n')
}

/** The Markdown files and indexes. Each folder of pages is also one bundle. */
export const agentFiles = llms(source, {
  renderPage: renderMarkdown,
  renderUrl: (item) => absoluteUrl(item.url),
  section: ({ index, children }) => {
    const page = index ?? children.find((node) => node.type === 'page')
    // One bundle for each folder at the top, at the address of the folder.
    return page !== undefined && { asPath: `/${page.url.split('/')[1]}` }
  },
})
