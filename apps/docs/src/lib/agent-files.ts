import { agentFiles } from './source'

export async function serveAgentFile(path: string): Promise<Response> {
  return (await agentFiles.serve(path)) ?? new Response('Not found', { status: 404 })
}
