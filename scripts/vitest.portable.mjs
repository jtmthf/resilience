import { playwright } from '@vitest/browser-playwright'
import { cloudflareTest } from '@cloudflare/vitest-plugin'

const include = ['packages/*/tests/*.portable.test.ts', 'packages/*/tests/*.vitest.test.ts']
export default {
  test: {
    projects: [
      { test: { name: 'node', include: [...include, 'packages/*/tests/*.node.test.ts'] } },
      {
        test: {
          name: 'browser',
          include,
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
        test: { name: 'workers', include },
      },
    ],
  },
}
