import { createRequire } from 'node:module'
import { build } from 'esbuild'
import { Miniflare, convertV4MiniflareOptions } from 'miniflare'

const require = createRequire(import.meta.url)
const miniflarePackage = require('miniflare/package.json')

export async function runInEdge(consumerDir) {
  const bundle = await build({
    stdin: {
      contents: `
        import { runPortableScenario } from './portable.mjs'
        import { runUsingScenario } from './using.mjs'

        export default {
          async fetch() {
            return Response.json({
              scenario: await runPortableScenario(),
              using: runUsingScenario(),
            })
          },
        }
      `,
      resolveDir: consumerDir,
      sourcefile: 'edge-entry.mjs',
      loader: 'js',
    },
    bundle: true,
    format: 'esm',
    platform: 'browser',
    conditions: ['workerd', 'worker'],
    target: 'esnext',
    write: false,
    logLevel: 'silent',
  })

  const script = bundle.outputFiles[0]?.text
  if (!script) {
    throw new Error('Expected esbuild to emit an edge worker bundle')
  }

  const miniflare = new Miniflare(
    convertV4MiniflareOptions({
      modules: true,
      script,
      compatibilityDate: '2026-12-20',
    }),
  )

  try {
    const response = await miniflare.dispatchFetch('http://localhost/')
    if (!response.ok) {
      throw new Error(`Edge host returned HTTP ${response.status}: ${await response.text()}`)
    }

    return {
      result: await response.json(),
      version: `Cloudflare Workers workerd ${miniflarePackage.dependencies.workerd} (Miniflare ${miniflarePackage.version})`,
    }
  } finally {
    await miniflare.dispose()
  }
}
