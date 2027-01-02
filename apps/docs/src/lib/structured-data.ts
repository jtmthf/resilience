import { getBreadcrumbItems } from 'fumadocs-core/breadcrumb'
import { absoluteUrl, repositoryUrl, siteName, siteUrl } from './site'
import { source, type Page } from './source'

type Data = Readonly<Record<string, unknown>> & { readonly '@type': string }

const context = { '@context': 'https://schema.org' }

export function siteData(): Data[] {
  return [
    { ...context, '@type': 'WebSite', name: siteName, url: siteUrl },
    {
      ...context,
      '@type': 'SoftwareSourceCode',
      name: siteName,
      codeRepository: repositoryUrl,
      programmingLanguage: 'TypeScript',
    },
  ]
}

export function pageData(page: Page): Data {
  return {
    ...context,
    '@type': page.data.api === undefined ? 'TechArticle' : 'APIReference',
    headline: page.data.title,
    description: page.data.description,
    url: absoluteUrl(page.url),
  }
}

export function breadcrumbData(page: Page): Data {
  // A section has no page of its own, and every item needs an address.
  const items = getBreadcrumbItems(page.url, source.getPageTree(), { includePage: true }).filter(
    ({ url }) => url !== undefined,
  )
  return {
    ...context,
    '@type': 'BreadcrumbList',
    itemListElement: items.map(({ name, url }, index) => ({
      '@type': 'ListItem',
      position: index + 1,
      name: typeof name === 'string' ? name : undefined,
      item: absoluteUrl(url ?? page.url),
    })),
  }
}
