import { serveAgentFile } from '@/lib/agent-files'

export const revalidate = false

export const GET = (): Promise<Response> => serveAgentFile('/llms-full.txt')
