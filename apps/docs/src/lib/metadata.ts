import type { Metadata } from 'next'
import { siteName } from './site'
import type { Page } from './source'

export function socialCardSegments({ slugs }: Page): string[] {
  return [...(slugs.length === 0 ? ['index'] : slugs), 'card.png']
}

/** What search engines and link previews show. Every address comes from the same page. */
export function pageMetadata(page: Page): Metadata {
  const { title, description } = page.data
  const isHome = page.url === '/'
  return {
    title: isHome ? { absolute: `${siteName}: ${title}` } : title,
    description,
    alternates: {
      canonical: page.url,
      types: { 'text/markdown': isHome ? '/index.md' : `${page.url}.md` },
    },
    openGraph: {
      type: isHome ? 'website' : 'article',
      siteName,
      title,
      description,
      url: page.url,
      images: {
        url: `/og/${socialCardSegments(page).join('/')}`,
        width: 1200,
        height: 630,
        alt: `${title}. ${description}`,
      },
    },
    twitter: { card: 'summary_large_image' },
  }
}
