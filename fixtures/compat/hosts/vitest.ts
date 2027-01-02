import { cloudflareTest } from '@cloudflare/vitest-plugin'
import { playwright } from '@vitest/browser-playwright'
import { defineConfig, type ViteUserConfig } from 'vitest/config'

const packages = '../../packages/*/tests'
const include = [
  'tests/*.portable.test.ts',
  `${packages}/*.portable.test.ts`,
  `${packages}/*.vitest.test.ts`,
]

// Portable files already share one global on Bun, so they can share workers here too. Node.js keeps a
// worker for each file because its retention tests need a heap of their own.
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
