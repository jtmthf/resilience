import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { cpSync, mkdirSync, mkdtempDisposableSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

using consumer = mkdtempDisposableSync(join(tmpdir(), 'resilience-consumer-'))
cpSync(join(import.meta.dirname, 'packed-consumer'), consumer.path, { recursive: true })
mkdirSync(join(consumer.path, 'artifacts'))

function pack(name) {
  const file = join(consumer.path, 'artifacts', `fixture-${name}.tgz`)
  const output = execFileSync(
    'pnpm',
    ['--filter', `@fixture/${name}`, 'pack', '--out', file, '--json'],
    {
      encoding: 'utf8',
    },
  )
  const { files, manifest } = JSON.parse(output)
  assert.equal(manifest.name, `@fixture/${name}`)
  assert.deepEqual(files.map(({ path }) => path).sort(), [
    'dist/index.d.ts',
    'dist/index.js',
    'package.json',
  ])
  return manifest
}

const alpha = pack('alpha')
const beta = pack('beta')
assert.deepEqual(alpha.dependencies ?? {}, {})
assert.deepEqual(beta.dependencies, { '@fixture/alpha': `^${alpha.version}` })

const options = { cwd: consumer.path, stdio: 'inherit' }
execFileSync('pnpm', ['install', '--offline'], options)
execFileSync(process.execPath, ['runtime.mjs'], options)
execFileSync(
  'pnpm',
  ['--filter', '@fixture/alpha', 'exec', 'tsc', '--project', join(consumer.path, 'tsconfig.json')],
  { stdio: 'inherit' },
)
