import { DocsLayout } from 'fumadocs-ui/layouts/notebook'
import type { ReactNode } from 'react'
import { baseLayout } from '@/lib/layout'
import { source } from '@/lib/source'

export default function Layout({ children }: { children: ReactNode }) {
  return (
    <DocsLayout
      {...baseLayout}
      nav={{ ...baseLayout.nav, mode: 'top' }}
      sidebar={{ collapsible: false }}
      tree={source.getPageTree()}
    >
      {children}
    </DocsLayout>
  )
}
