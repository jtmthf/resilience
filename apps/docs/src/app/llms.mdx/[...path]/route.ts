import { serveAgentFile } from '@/lib/agent-files'
import { agentFiles } from '@/lib/source'

export const revalidate = false
export const dynamicParams = false

interface Context {
  readonly params: Promise<{ path: string[] }>
}

export async function GET(_request: Request, { params }: Context): Promise<Response> {
  return serveAgentFile(`/${(await params).path.join('/')}`)
}

export async function generateStaticParams(): Promise<{ path: string[] }[]> {
  const files = await agentFiles.files()
  return files
    .filter((file) => file !== '/llms.txt' && file !== '/llms-full.txt')
    .map((file) => ({ path: decodeURI(file).slice(1).split('/') }))
}
