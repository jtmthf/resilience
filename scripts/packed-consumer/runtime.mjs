import assert from 'node:assert/strict'
import { realpathSync } from 'node:fs'
import { sep } from 'node:path'
import { fileURLToPath } from 'node:url'

for (const name of ['@fixture/alpha', '@fixture/beta']) {
  const entry = realpathSync(fileURLToPath(import.meta.resolve(name)))
  assert.ok(
    entry.startsWith(import.meta.dirname + sep),
    `${name} resolved outside the consumer: ${entry}`,
  )
}

const alpha = await import('@fixture/alpha')
const beta = await import('@fixture/beta')

assert.equal(alpha.joinTokens([' hello ', 'WORLD']), 'Hello World', 'alpha public entry point')
assert.equal(
  beta.summarizeTokens([' hello ', 'WORLD']),
  '[Hello World]',
  'beta public entry point resolves alpha from the packed installation',
)

const undeclaredEntryPoints = [
  '@fixture/alpha/internal',
  '@fixture/alpha/src/internal.ts',
  '@fixture/alpha/dist/index.js',
  '@fixture/beta/internal',
  '@fixture/beta/src/internal.ts',
  '@fixture/beta/dist/index.js',
]

for (const specifier of undeclaredEntryPoints) {
  await assert.rejects(import(specifier), { code: 'ERR_PACKAGE_PATH_NOT_EXPORTED' }, specifier)
}

console.log('Packed consumer runtime checks passed.')
