import { cloudflareTest } from '@cloudflare/vitest-plugin'
import { playwright } from '@vitest/browser-playwright'
import { defineConfig, type ViteUserConfig } from 'vitest/config'

const packages = '../../packages/*/tests'
const portable = ['tests/*.portable.test.ts', `${packages}/*.portable.test.ts`]
const isolated = [`${packages}/*.vitest.test.ts`]
const include = [...portable, ...isolated]
const workerd = () => cloudflareTest({ miniflare: { compatibilityDate: '2026-12-20' } })

// Only the CI job for these hosts has a machine to itself, so only there does a timeout show that a test is
// slow. Elsewhere other work can slow any test down by more than ten times.
const testTimeout = process.env['CI'] ? 5_000 : 30_000

const config: ViteUserConfig = defineConfig({
  test: {
    projects: [
      {
        test: {
          name: 'node',
          testTimeout,
          include: [...include, 'tests/*.node.test.ts', `${packages}/*.node.test.ts`],
        },
      },
      {
        test: {
          name: 'browser',
          testTimeout,
          include,
          browser: {
            enabled: true,
            headless: true,
            provider: playwright(),
            instances: [{ browser: 'chromium' }],
          },
        },
      },
      // Starting workerd for each file takes most of its time. Portable files can share it, as they already
      // share one global on Bun. Vitest files can't, because a clock stub that throws also reaches the runner.
      {
        plugins: [workerd()],
        test: { name: 'workers', testTimeout, include: portable, isolate: false },
      },
      {
        plugins: [workerd()],
        test: { name: 'workers-isolated', testTimeout, include: isolated },
      },
    ],
  },
})
export default config
