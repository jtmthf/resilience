import assert from 'node:assert/strict'
import { readFileSync, realpathSync } from 'node:fs'
import { join, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import consumer from './package.json' with { type: 'json' }

for (const name of Object.keys(consumer.dependencies)) {
  const file = join(import.meta.dirname, 'node_modules', name, 'package.json')
  const manifest = JSON.parse(readFileSync(file, 'utf8'))
  for (const subpath of Object.keys(manifest.exports)) {
    const specifier = name + subpath.slice(1)
    const entry = realpathSync(fileURLToPath(import.meta.resolve(specifier)))
    assert.ok(
      entry.startsWith(import.meta.dirname + sep),
      specifier + ' resolved outside the consumer',
    )
    await import(specifier)
  }
  for (const path of ['/internal', '/src/index.ts', '/dist/index.js']) {
    await assert.rejects(
      import(name + path),
      { code: 'ERR_PACKAGE_PATH_NOT_EXPORTED' },
      name + path,
    )
  }
}
