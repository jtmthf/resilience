import { HomeLayout } from 'fumadocs-ui/layouts/home'
import type { Metadata } from 'next'
import Link from 'next/link'
import { baseLayout, menuLinks } from '@/lib/layout'
import { repositoryUrl } from '@/lib/site'
import { source } from '@/lib/source'

export const metadata: Metadata = { title: 'Page not found' }

export default function NotFound() {
  return (
    <HomeLayout {...baseLayout} links={menuLinks}>
      <div className="missing prose">
        <h1>There is no page here</h1>
        <p>It may have moved. These pages exist:</p>
        <ul>
          {source.getPages().map(({ url, data }) => (
            <li key={url}>
              <Link href={url}>{data.title}</Link>
            </li>
          ))}
        </ul>
        <p>
          If a link on this site brought you here, please{' '}
          <a href={`${repositoryUrl}/issues/new`}>report it</a>.
        </p>
      </div>
    </HomeLayout>
  )
}
