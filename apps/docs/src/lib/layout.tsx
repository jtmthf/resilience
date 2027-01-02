import type { BaseLayoutProps } from 'fumadocs-ui/layouts/shared'
import { Logo } from '@/components/logo'
import { repositoryUrl } from './site'

export const baseLayout: BaseLayoutProps = {
  nav: { title: <Logo /> },
  githubUrl: repositoryUrl,
}

export const sections: NonNullable<BaseLayoutProps['links']> = [
  { text: 'Get started', url: '/get-started', active: 'nested-url' },
  { text: 'Guides', url: '/guides/refresh-a-cache-once', active: 'nested-url' },
  { text: 'Reference', url: '/reference/timeout', active: 'nested-url' },
  { text: 'Releases', url: '/resources/releases', active: 'url' },
]
