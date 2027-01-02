import { getBreadcrumbItems } from 'fumadocs-core/breadcrumb'
import { absoluteUrl, repositoryUrl, siteDescription, siteName, siteUrl } from './site'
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
      description: siteDescription,
      codeRepository: repositoryUrl,
      programmingLanguage: 'TypeScript',
      license: 'https://opensource.org/license/mit',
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
  const items = getBreadcrumbItems(page.url, source.getPageTree(), { includePage: true })
  return {
    ...context,
    '@type': 'BreadcrumbList',
    itemListElement: items.map(({ name, url }, index) => ({
      '@type': 'ListItem',
      position: index + 1,
      name: typeof name === 'string' ? name : undefined,
      ...(url !== undefined && { item: absoluteUrl(url) }),
    })),
  }
}
