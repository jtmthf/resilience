import { globSync, readFileSync } from 'node:fs'
import { join, matchesGlob } from 'node:path'
import { expect, it } from 'vitest'

interface Manifest {
  readonly name: string
  readonly exports: Readonly<Record<string, { readonly import: string }>>
  readonly dependencies?: Readonly<Record<string, string>>
}

interface LintConfig {
  readonly overrides: readonly {
    readonly files: readonly string[]
    readonly rules: Readonly<Record<string, unknown>>
  }[]
}

const root = join(import.meta.dirname, '../../..')
const readJson = (path: string): unknown => JSON.parse(readFileSync(join(root, path), 'utf8'))

// Bundled into the packages that use them and never published.
const bundled = ['@resiliencejs/decimal', '@resiliencejs/subscription']
const packages = globSync('packages/*/package.json', { cwd: root }).map((path) => ({
  directory: join(path, '..'),
  manifest: readJson(path) as Manifest,
}))

it('depends on every public package', () => {
  const { dependencies = {} } = readJson('fixtures/compat/package.json') as Manifest
  const missing = packages
    .map(({ manifest }) => manifest.name)
    .filter((name) => !bundled.includes(name) && !Object.hasOwn(dependencies, name))
  expect(missing).toEqual([])
})

it('lints every package entry point as export-only', () => {
  const { overrides } = readJson('.oxlintrc.json') as LintConfig
  const patterns = overrides
    .filter(({ rules }) => 'eslint-js/no-restricted-syntax' in rules)
    .flatMap(({ files }) => files)
  const entryPoints = packages.flatMap(({ directory, manifest }) =>
    Object.values(manifest.exports).map((target) =>
      join(directory, target.import.replace('./dist/', 'src/').replace(/\.js$/, '.ts')),
    ),
  )
  expect(entryPoints).not.toEqual([])
  expect(
    entryPoints.filter((path) => !patterns.some((pattern) => matchesGlob(path, pattern))),
  ).toEqual([])
})
