import { createReadStream, existsSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { extname, join, relative, resolve, sep } from 'node:path'
import { chromium } from 'playwright'

const require = createRequire(import.meta.url)
const playwrightVersion = require('playwright/package.json').version

const contentTypes = new Map([
  ['.html', 'text/html; charset=utf-8'],
  ['.js', 'text/javascript; charset=utf-8'],
  ['.json', 'application/json; charset=utf-8'],
  ['.mjs', 'text/javascript; charset=utf-8'],
])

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

function browserHtml(consumerDir) {
  const imports = browserImportMap(consumerDir)
  return `<!doctype html>
<html>
  <head>
    <meta charset="utf-8" />
    <title>Compatibility fixture host check</title>
    <script type="importmap">${JSON.stringify({ imports })}</script>
  </head>
  <body>
    <script type="module">
      try {
        const [{ runPortableScenario }, { runUsingScenario }] = await Promise.all([
          import('/portable.mjs'),
          import('/using.mjs'),
        ])
        globalThis.__portableHostResult = {
          ok: true,
          result: {
            scenario: await runPortableScenario(),
            using: runUsingScenario(),
          },
        }
      } catch (error) {
        globalThis.__portableHostResult = {
          ok: false,
          error: error instanceof Error ? (error.stack ?? error.message) : String(error),
        }
      }
    </script>
  </body>
</html>`
}

function createConsumerServer(consumerDir) {
  const realConsumerDir = realpathSync(consumerDir)
  const html = browserHtml(realConsumerDir)
  const server = createServer((request, response) => {
    try {
      const url = new URL(request.url ?? '/', 'http://127.0.0.1')
      if (url.pathname === '/__portable-browser.html') {
        response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
        response.end(html)
        return
      }

      const relativePath = decodeURIComponent(url.pathname).replace(/^\/+/, '')
      const requestedPath = resolve(realConsumerDir, relativePath)
      if (!requestedPath.startsWith(`${realConsumerDir}${sep}`) || !existsSync(requestedPath)) {
        response.writeHead(404)
        response.end('Not found')
        return
      }

      const realFilePath = realpathSync(requestedPath)
      if (
        !realFilePath.startsWith(`${realConsumerDir}${sep}`) ||
        !statSync(realFilePath).isFile()
      ) {
        response.writeHead(403)
        response.end('Forbidden')
        return
      }

      const contentType = contentTypes.get(extname(realFilePath))
      if (!contentType) {
        response.writeHead(403)
        response.end('Unsupported file type')
        return
      }

      response.writeHead(200, { 'content-type': contentType })
      createReadStream(realFilePath).pipe(response)
    } catch {
      response.writeHead(400)
      response.end('Bad request')
    }
  })

  return new Promise((ready, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => ready(server))
  })
}

export async function runInBrowser(consumerDir) {
  const server = await createConsumerServer(consumerDir)
  let browser
  try {
    browser = await chromium.launch()
    const address = server.address()
    if (!address || typeof address === 'string') {
      throw new Error('Expected the browser host server to listen on a TCP port')
    }

    const page = await browser.newPage()
    const pageErrors = []
    page.on('pageerror', (error) => pageErrors.push(error.message))
    await page.goto(`http://127.0.0.1:${address.port}/__portable-browser.html`, {
      waitUntil: 'load',
    })
    await page.waitForFunction(() => '__portableHostResult' in globalThis, undefined, {
      timeout: 15000,
    })
    const payload = await page.evaluate(() => globalThis.__portableHostResult)
    if (!payload?.ok) {
      throw new Error(
        `Browser host failed to load or execute the portable scenario: ${
          payload?.error ?? pageErrors.join('\n')
        }`,
      )
    }

    return {
      result: payload.result,
      version: `Chromium ${browser.version()} (Playwright ${playwrightVersion})`,
    }
  } finally {
    if (browser) {
      await browser.close()
    }
    await new Promise((closed) => server.close(closed))
  }
}
