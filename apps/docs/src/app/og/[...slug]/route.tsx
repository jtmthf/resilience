import { generateOGImage } from 'fumadocs-ui/og'
import { socialCardSegments } from '@/lib/metadata'
import { siteName } from '@/lib/site'
import { source } from '@/lib/source'

export const revalidate = false
export const dynamicParams = false

interface Context {
  readonly params: Promise<{ slug: string[] }>
}

export async function GET(_request: Request, { params }: Context): Promise<Response> {
  const segments = (await params).slug.slice(0, -1)
  const page = source.getPage(segments[0] === 'index' ? [] : segments)
  if (page === undefined) return new Response('Not found', { status: 404 })
  const { title, description } = page.data
  return generateOGImage({ title, description, site: siteName, primaryColor: '#384ce0' })
}

export function generateStaticParams(): { slug: string[] }[] {
  return source.getPages().map((page) => ({ slug: socialCardSegments(page) }))
}
