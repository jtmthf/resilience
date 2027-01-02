import type { Metadata } from 'next'
import Link from 'next/link'
import { pageComponents } from '@/components/mdx'
import { StructuredData } from '@/components/structured-data'
import { pageMetadata } from '@/lib/metadata'
import { source, type Page } from '@/lib/source'
import { siteData } from '@/lib/structured-data'

function homePage(): Page {
  const page = source.getPage([])
  if (page === undefined) throw new Error('content/index.mdx is missing')
  return page
}

export const generateMetadata = (): Metadata => pageMetadata(homePage())

export default async function Home() {
  const page = homePage()
  const { body: Body } = await page.data.load()
  return (
    <div className="home">
      <StructuredData data={siteData()} />
      <section>
        <p className="eyebrow">Resilience for TypeScript</p>
        <h1>{page.data.title}</h1>
        <p className="lead">{page.data.description}</p>
        <p className="actions">
          <Link className="primary" href="/get-started">
            Get started
          </Link>
          <Link className="secondary" href="/guides/refresh-a-cache-once">
            Read a guide
          </Link>
        </p>
      </section>
      <div className="body prose">
        <Body components={pageComponents} />
      </div>
    </div>
  )
}
