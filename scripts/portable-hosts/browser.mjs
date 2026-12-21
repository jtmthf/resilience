import { readFileSync, realpathSync } from 'node:fs'
import { join, relative, sep } from 'node:path'
import { chromium } from 'playwright'

function browserImportMap(consumerDir) {
  const consumer = JSON.parse(readFileSync(join(consumerDir, 'package.json'), 'utf8'))
  const imports = {}
  for (const name of Object.keys(consumer.dependencies ?? {})) {
    const packageDir = join(consumerDir, 'node_modules', ...name.split('/'))
    const manifest = JSON.parse(readFileSync(join(packageDir, 'package.json'), 'utf8'))
    for (const [subpath, target] of Object.entries(manifest.exports ?? {})) {
      const entry = typeof target === 'string' ? target : target.import
      if (typeof entry !== 'string') {
        continue
      }
      const specifier = subpath === '.' ? name : `${name}/${subpath.replace(/^\.\//, '')}`
      const path = relative(consumerDir, join(packageDir, entry)).split(sep).join('/')
      imports[specifier] = `/${path}`
    }
  }
  return imports
}

// Load untransformed ESM with the installed export map, without a local HTTP server.
export async function runInBrowser(consumerDir) {
  const root = realpathSync(consumerDir)
  const imports = browserImportMap(root)
  const browser = await chromium.launch()
  try {
    const page = await browser.newPage()
    await page.route('https://consumer.test/**', async (route) => {
      const { pathname } = new URL(route.request().url())
      if (pathname === '/') {
        return route.fulfill({
          contentType: 'text/html',
          body: `<script type="importmap">${JSON.stringify({ imports })}</script>`,
        })
      }
      if (!pathname.endsWith('.js') && !pathname.endsWith('.mjs')) return route.abort()
      const path = realpathSync(join(root, pathname))
      if (!path.startsWith(root + sep)) return route.abort()
      return route.fulfill({ path, contentType: 'text/javascript' })
    })
    await page.goto('https://consumer.test/')
    const result = await page.evaluate(async () => {
      const { runPortableChecks } = await import('/portable-checks.mjs')
      return runPortableChecks()
    })
    return { result, version: browser.version() }
  } finally {
    await browser.close()
  }
}
