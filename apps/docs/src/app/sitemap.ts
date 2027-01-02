import type { MetadataRoute } from 'next'
import { lastModified } from '@/lib/last-modified'
import { absoluteUrl } from '@/lib/site'
import { source } from '@/lib/source'

export default function sitemap(): MetadataRoute.Sitemap {
  return source.getPages().map((page) => {
    const date = lastModified(`content/${page.path}`)
    return { url: absoluteUrl(page.url), ...(date !== undefined && { lastModified: date }) }
  })
}
