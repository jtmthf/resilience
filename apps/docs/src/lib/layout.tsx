import { LinkItem, type BaseLayoutProps, type MainItemType } from 'fumadocs-ui/layouts/shared'
import { Logo } from '@/components/logo'
import { repositoryUrl } from './site'

const sections: readonly MainItemType[] = [
  { text: 'Get started', url: '/get-started', active: 'nested-url' },
  { text: 'Guides', url: '/guides/refresh-a-cache-once', active: 'nested-url' },
  { text: 'Reference', url: '/reference/timeout', active: 'nested-url' },
  { text: 'Releases', url: '/resources/releases', active: 'url' },
]

// The layouts put their own links in different places, so the sections follow the logo in both.
export const baseLayout: BaseLayoutProps = {
  nav: {
    title: <Logo />,
    children: (
      <div className="sections">
        {sections.map((item) => (
          <LinkItem key={item.url} item={item}>
            {item.text}
          </LinkItem>
        ))}
      </div>
    ),
  },
  githubUrl: repositoryUrl,
}

/** For the menu on a phone, where the sections do not fit beside the logo. */
export const menuLinks: NonNullable<BaseLayoutProps['links']> = sections.map((item) => ({
  ...item,
  on: 'menu',
}))
