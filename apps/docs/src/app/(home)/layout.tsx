import { HomeLayout } from 'fumadocs-ui/layouts/home'
import type { ReactNode } from 'react'
import { baseLayout, sections } from '@/lib/layout'

export default function Layout({ children }: { children: ReactNode }) {
  return (
    <HomeLayout {...baseLayout} links={sections}>
      {children}
    </HomeLayout>
  )
}
