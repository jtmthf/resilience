import type { MetadataRoute } from 'next'
import { absoluteUrl } from '@/lib/site'

// Previews stay crawlable, so that crawlers can read the `noindex` header from `src/proxy.ts`.
export default function robots(): MetadataRoute.Robots {
  return { rules: { userAgent: '*', allow: '/' }, sitemap: absoluteUrl('/sitemap.xml') }
}
