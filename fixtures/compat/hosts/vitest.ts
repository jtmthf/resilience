import { cloudflareTest } from '@cloudflare/vitest-plugin'
import { playwright } from '@vitest/browser-playwright'
import { defineConfig, type ViteUserConfig } from 'vitest/config'

const packages = '../../packages/*/tests'
const portable = ['tests/*.portable.test.ts', `${packages}/*.portable.test.ts`]
const isolated = [`${packages}/*.vitest.test.ts`]
const include = [...portable, ...isolated]
const workerd = () => cloudflareTest({ miniflare: { compatibilityDate: '2026-12-20' } })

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
        test: { name: 'workers', include: portable, isolate: false },
      },
      {
        plugins: [workerd()],
        test: { name: 'workers-isolated', include: isolated },
      },
    ],
  },
})
export default config
