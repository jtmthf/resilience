import { cloudflareTest } from '@cloudflare/vitest-plugin'
import { playwright } from '@vitest/browser-playwright'
import { defineConfig, type ViteUserConfig } from 'vitest/config'

const packages = '../../packages/*/tests'
const include = [
  'tests/*.portable.test.ts',
  `${packages}/*.portable.test.ts`,
  `${packages}/*.vitest.test.ts`,
]

// Portable files already share one global on Bun, and Vitest files restore what they stub, so Chromium and
// Workers reuse workers between files. Node.js does not, because its retention tests need their own heap.
const config: ViteUserConfig = defineConfig({
  test: {
    projects: [
      {
        test: {
          name: 'node',
          include: [...include, 'tests/*.node.test.ts', `${packages}/*.node.test.ts`],
        },
      },
      {
        test: {
          name: 'browser',
          include,
          isolate: false,
          browser: {
            enabled: true,
            headless: true,
            provider: playwright(),
            instances: [{ browser: 'chromium' }],
          },
        },
      },
      {
        plugins: [cloudflareTest({ miniflare: { compatibilityDate: '2026-12-20' } })],
        test: { name: 'workers', include, isolate: false },
      },
    ],
  },
})
export default config
