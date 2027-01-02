import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { agentFiles } from './source'

const versions = readFile(join(process.cwd(), '.generated', 'versions.md'), 'utf8')

/** Indexes and bundles also say which versions they describe. A page names its own. */
export async function serveAgentFile(path: string): Promise<Response> {
  const response = await agentFiles.serve(path)
  if (response === undefined) return new Response('Not found', { status: 404 })
  if (path.endsWith('.md')) return response
  return new Response(`${(await response.text()).trimEnd()}\n\n${await versions}`, response)
}
