import { createFromSource } from 'fumadocs-core/search/server'
import { stemmer } from '@zbsearch/stemmers/english'
import { source } from '@/lib/source'

const longestQuery = 100
const mostResults = 20
const longestExcerpt = 300

const index = createFromSource(source, {
  buildIndex: async (page) => {
    const { title, description, api } = page.data
    const { headings, contents } = await page.data.structuredData()
    // Code is not indexed, so name the documented exports.
    const exported = api && { heading: undefined, content: `Exports: ${api.names.join(', ')}` }
    return {
      id: page.url,
      url: page.url,
      title,
      description,
      structuredData: { headings, contents: exported ? [exported, ...contents] : contents },
    }
  },
  // Finds “timeouts” when a page says “timeout”.
  tokenizer: { language: 'multilingual', stemming: true, stemmer },
})

/** One index for the search dialog and for anyone else. Documented on the page for coding agents. */
export async function GET(request: Request): Promise<Response> {
  const { searchParams } = new URL(request.url)
  const query = searchParams.get('query')?.trim() ?? ''
  const limit = Number(searchParams.get('limit') ?? mostResults)
  if (query === '') return refuse('query is required')
  if (query.length > longestQuery) {
    return refuse(`query is longer than ${longestQuery} characters`)
  }
  if (!Number.isInteger(limit) || limit < 1 || limit > mostResults) {
    return refuse(`limit must be a whole number from 1 to ${mostResults}`)
  }
  const results = await index.search(query, { limit })
  return Response.json(
    results.slice(0, limit).map((result) => ({ ...result, content: excerpt(result.content) })),
  )
}

function refuse(error: string): Response {
  return Response.json({ error }, { status: 400 })
}

function excerpt(content: string): string {
  return content.length <= longestExcerpt ? content : `${content.slice(0, longestExcerpt - 1)}…`
}
