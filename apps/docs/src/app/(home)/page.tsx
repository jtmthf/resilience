import type { Metadata } from 'next'
import Link from 'next/link'
import { pageComponents } from '@/components/mdx'
import { StructuredData } from '@/components/structured-data'
import { pageMetadata } from '@/lib/metadata'
import { relatedPages, source, type Page } from '@/lib/source'
import { siteData } from '@/lib/structured-data'

const accented = 'a time limit'

function homePage(): Page {
  const page = source.getPage([])
  if (page === undefined) throw new Error('content/index.mdx is missing')
  return page
}

/** `/get-started` is in “get started”. */
const sectionOf = (url: string): string => url.split('/')[1]?.replaceAll('-', ' ') ?? ''

export const generateMetadata = (): Metadata => pageMetadata(homePage())

export default async function Home() {
  const page = homePage()
  const { body: Example } = await page.data.load()
  return (
    <div className="home">
      <StructuredData data={siteData()} />
      <div className="hero">
        <section>
          <p className="eyebrow">Resilience for TypeScript</p>
          <h1>
            {page.data.title.replace(accented, '')}
            <span className="accent">{accented}</span>
          </h1>
          <p className="lead">{page.data.description}</p>
          <p className="actions">
            <Link className="primary" href="/get-started">
              Get started
            </Link>
            <Link href="/reference/timeout">API reference</Link>
          </p>
        </section>
        <div className="example">
          <Example components={pageComponents} />
        </div>
      </div>
      <nav className="band" aria-label="Where to go next">
        {relatedPages(page).map(({ url, data }) => (
          <Link key={url} href={url}>
            <p className="label">{sectionOf(url)}</p>
            <h2>{data.title}</h2>
            <p>{data.description}</p>
          </Link>
        ))}
      </nav>
    </div>
  )
}
