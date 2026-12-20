import { spawnSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const alphaSource = resolve(root, 'fixtures/alpha/src/internal.ts')
const betaSource = resolve(root, 'fixtures/beta/src/internal.ts')
const alphaManifest = resolve(root, 'fixtures/alpha/package.json')

const originalAlphaSource = readFileSync(alphaSource, 'utf8')
const originalBetaSource = readFileSync(betaSource, 'utf8')
const originalAlphaManifest = readFileSync(alphaManifest, 'utf8')

function runPnpm(args, { expectFailure = false } = {}) {
  const result = spawnSync('pnpm', args, {
    cwd: root,
    encoding: 'utf8',
    env: {
      ...process.env,
      CI: '1',
      NO_COLOR: '1',
    },
  })

  const output = `${result.stdout ?? ''}${result.stderr ?? ''}`
  if (result.error) {
    throw result.error
  }
  if (expectFailure) {
    if (result.status === 0) {
      throw new Error(`Expected command to fail: pnpm ${args.join(' ')}\n${output}`)
    }
  } else if (result.status !== 0) {
    throw new Error(`Command failed: pnpm ${args.join(' ')}\n${output}`)
  }
  return output
}

function assert(condition, message, output) {
  if (!condition) {
    throw new Error(`${message}${output ? `\n\nCommand output:\n${output}` : ''}`)
  }
}

function section(title) {
  console.log(`\n## ${title}`)
}

function restoreFiles() {
  writeFileSync(alphaSource, originalAlphaSource)
  writeFileSync(betaSource, originalBetaSource)
  writeFileSync(alphaManifest, originalAlphaManifest)
}

try {
  section('Lint, formatting and dependency checks pass on the acyclic workspace')
  const baselineLint = runPnpm(['lint'])
  console.log(baselineLint)
  const baselineFormat = runPnpm(['format:check'])
  console.log(baselineFormat)
  const baselineDependencies = runPnpm(['verify:dependencies'])
  console.log(baselineDependencies)
  assert(
    baselineDependencies.includes('acyclic'),
    'Expected the workspace dependency graph to be acyclic',
    baselineDependencies,
  )

  section('A type-aware lint violation fails the lint check')
  writeFileSync(
    alphaSource,
    `${originalAlphaSource}\nexport function startUnawaitedWork(): void {\n  Promise.resolve('pending')\n}\n`,
  )
  const failedLint = runPnpm(['lint'], { expectFailure: true })
  console.log(failedLint)
  assert(
    failedLint.includes('fixtures/alpha/src/internal.ts') &&
      failedLint.includes('no-floating-promises'),
    'Expected Oxlint to report the type-aware no-floating-promises violation',
    failedLint,
  )
  restoreFiles()

  section('A formatting violation fails the format check')
  writeFileSync(betaSource, `${originalBetaSource}\nexport const badlyFormatted=   'value'\n`)
  const failedFormat = runPnpm(['format:check'], { expectFailure: true })
  console.log(failedFormat)
  assert(
    failedFormat.includes('fixtures/beta/src/internal.ts'),
    'Expected Oxfmt to list the unformatted fixture source',
    failedFormat,
  )
  restoreFiles()

  section('A reverse dependency between fixtures fails dependency validation')
  const manifest = JSON.parse(originalAlphaManifest)
  manifest.dependencies = { ...manifest.dependencies, '@fixture/beta': 'workspace:^' }
  writeFileSync(alphaManifest, `${JSON.stringify(manifest, null, 2)}\n`)
  const failedDependencies = runPnpm(['verify:dependencies'], { expectFailure: true })
  console.log(failedDependencies)
  assert(
    failedDependencies.includes('@fixture/alpha -> @fixture/beta -> @fixture/alpha') &&
      failedDependencies.includes('cycle'),
    'Expected dependency validation to report the fixture cycle',
    failedDependencies,
  )
  restoreFiles()

  section('Restored workspace passes lint, formatting and dependency checks')
  const restoredLint = runPnpm(['lint'])
  console.log(restoredLint)
  const restoredFormat = runPnpm(['format:check'])
  console.log(restoredFormat)
  const restoredDependencies = runPnpm(['verify:dependencies'])
  console.log(restoredDependencies)
  assert(
    restoredDependencies.includes('acyclic'),
    'Expected the restored dependency graph to be acyclic',
    restoredDependencies,
  )

  console.log('\nAll quality check demonstrations passed.')
} finally {
  restoreFiles()
}
