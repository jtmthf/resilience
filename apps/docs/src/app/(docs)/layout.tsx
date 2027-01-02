import { DocsLayout } from 'fumadocs-ui/layouts/docs'
import type { ReactNode } from 'react'
import { baseLayout } from '@/lib/layout'
import { source } from '@/lib/source'

export default function Layout({ children }: { children: ReactNode }) {
  return (
    <DocsLayout {...baseLayout} tree={source.getPageTree()}>
      {children}
    </DocsLayout>
  )
}
