import { createMDX } from 'fumadocs-mdx/next'
import type { NextConfig } from 'next'

const config: NextConfig = {
  reactStrictMode: true,
  poweredByHeader: false,
  // Twoslash runs the native compiler.
  serverExternalPackages: ['typescript'],
  // One address has two forms, chosen in `src/proxy.ts`. A shared cache must not mix them up.
  headers: () =>
    Promise.resolve([{ source: '/:path*', headers: [{ key: 'Vary', value: 'Accept' }] }]),
  rewrites: () =>
    Promise.resolve([
      { source: '/:path*.md', destination: '/llms.mdx/:path*.md' },
      { source: '/:section/llms-full.txt', destination: '/llms.mdx/:section/llms-full.txt' },
    ]),
}

export default createMDX()(config)
