import {
  DocsBody,
  DocsDescription,
  DocsPage,
  DocsTitle,
  MarkdownCopyButton,
  ViewOptionsPopover,
} from 'fumadocs-ui/layouts/notebook/page'
import type { Metadata } from 'next'
import Link from 'next/link'
import { notFound } from 'next/navigation'
import { pageComponents } from '@/components/mdx'
import { absoluteUrl, repositoryUrl } from '@/lib/site'
import { pageMetadata } from '@/lib/metadata'
import { relatedPages, source } from '@/lib/source'
import { breadcrumbData, pageData } from '@/lib/structured-data'
import { StructuredData } from '@/components/structured-data'

interface Props {
  readonly params: Promise<{ slug: string[] }>
}

// Every other address is a 404.
export const dynamicParams = false

export function generateStaticParams(): { slug: string[] }[] {
  return source
    .getPages()
    .filter(({ url }) => url !== '/')
    .map(({ slugs }) => ({ slug: slugs }))
}

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const page = source.getPage((await params).slug)
  if (page === undefined) notFound()
  return pageMetadata(page)
}

export default async function Page({ params }: Props) {
  const page = source.getPage((await params).slug)
  if (page === undefined) notFound()
  const { body: Body, toc } = await page.data.load()
  const related = relatedPages(page)
  const markdownUrl = `${page.url}.md`
  const issueUrl = `${repositoryUrl}/issues/new?${new URLSearchParams({
    title: `Docs: ${page.data.title}`,
    body: `Page: ${absoluteUrl(page.url)}\n\nWhat were you trying to do, and what was missing or wrong?\n`,
  })}`
  const editUrl = `${repositoryUrl}/edit/main/apps/docs/content/${page.path}`
  const contentUrl = `${repositoryUrl}/blob/main/apps/docs/content/${page.path}`
  return (
    <DocsPage toc={toc} breadcrumb={{ className: 'eyebrow' }}>
      <StructuredData data={[pageData(page), breadcrumbData(page)]} />
      <DocsTitle>{page.data.title}</DocsTitle>
      <DocsDescription className="lead">{page.data.description}</DocsDescription>
      <div className="flex flex-row items-center gap-2">
        <MarkdownCopyButton markdownUrl={markdownUrl} />
        <ViewOptionsPopover markdownUrl={markdownUrl} githubUrl={contentUrl} />
      </div>
      <DocsBody>
        <Body components={pageComponents} />
        {related.length > 0 && (
          <>
            <h2 id="related-pages">Related pages</h2>
            <ul>
              {related.map(({ url, data }) => (
                <li key={url}>
                  <Link href={url}>{data.title}</Link>: {data.description}
                </li>
              ))}
            </ul>
          </>
        )}
      </DocsBody>
      <p className="text-sm text-fd-muted-foreground">
        Is something missing or wrong? <a href={editUrl}>Edit this page</a> or{' '}
        <a href={issueUrl}>report a problem</a>.
      </p>
    </DocsPage>
  )
}
