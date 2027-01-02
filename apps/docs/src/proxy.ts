import { isMarkdownPreferred } from 'fumadocs-core/negotiation'
import { NextResponse, type NextRequest } from 'next/server'
import { absoluteUrl } from '@/lib/site'

/** Chooses between HTML and Markdown, and says which addresses search engines may list. */
export default function proxy(request: NextRequest): NextResponse {
  const { pathname } = request.nextUrl
  const file = /^(.*)\.(?:md|txt)$/.exec(pathname)
  if (file) {
    const response = NextResponse.next()
    response.headers.set('X-Robots-Tag', 'noindex')
    if (pathname.endsWith('.md')) response.headers.set('Link', canonical(file[1] ?? '/'))
    return response
  }
  // `/index.md` is the Markdown of the homepage, but there is no page at `/index`.
  const response =
    pathname !== '/index' && isMarkdownPreferred(request, { markdownMediaTypes: ['text/markdown'] })
      ? NextResponse.rewrite(new URL(markdownFile(pathname), request.url))
      : NextResponse.next()
  if (process.env['VERCEL_ENV'] !== 'production') response.headers.set('X-Robots-Tag', 'noindex')
  return response
}

const markdownFile = (pathname: string): string => `${pathname === '/' ? '/index' : pathname}.md`

const canonical = (pathname: string): string =>
  `<${absoluteUrl(pathname === '/index' ? '/' : pathname)}>; rel="canonical"`

// Pages and their Markdown. Everything else has one form.
export const config = {
  matcher: ['/((?!_next/|api/|og/|llms\\.mdx/|.*\\.(?!md$|txt$)[a-z0-9]+$).*)'],
}
