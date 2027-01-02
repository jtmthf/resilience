import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { absoluteUrl } from './site'
import { agentFiles } from './source'

/** The bundles and the search have no page that links to them. */
const more = `## More ways to read

- All pages in one file: ${absoluteUrl('/llms-full.txt')}
- One section in one file: ${absoluteUrl('/guides/llms-full.txt')} or ${absoluteUrl('/reference/llms-full.txt')}
- Search by symptom or symbol, as JSON: ${absoluteUrl('/api/search?query=')}`

const versions = readFile(join(process.cwd(), '.generated', 'versions.md'), 'utf8')

/** Indexes and bundles also say which versions they describe. A page names its own. */
export async function serveAgentFile(path: string): Promise<Response> {
  const response = await agentFiles.serve(path)
  if (response === undefined) return new Response('Not found', { status: 404 })
  if (path.endsWith('.md')) return response
  const parts = [(await response.text()).trimEnd(), await versions]
  if (path === '/llms.txt') parts.push(more)
  return new Response(parts.join('\n\n'), response)
}
