import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const alphaSource = resolve(root, 'fixtures/alpha/src/index.ts')
const betaSource = resolve(root, 'fixtures/beta/src/internal.ts')

const alphaDistFiles = [
  resolve(root, 'fixtures/alpha/dist/index.js'),
  resolve(root, 'fixtures/alpha/dist/index.d.ts'),
]
const betaDistFiles = [
  resolve(root, 'fixtures/beta/dist/index.js'),
  resolve(root, 'fixtures/beta/dist/index.d.ts'),
]

const originalAlpha = readFileSync(alphaSource, 'utf8')
const originalBeta = readFileSync(betaSource, 'utf8')

function cleanOutputs() {
  for (const path of [
    'fixtures/alpha/dist',
    'fixtures/beta/dist',
    'fixtures/alpha/.turbo',
    'fixtures/beta/.turbo',
    '.turbo/cache',
  ]) {
    rmSync(resolve(root, path), { recursive: true, force: true })
  }
}

function runTurbo(args, { expectFailure = false } = {}) {
  const result = spawnSync(
    'pnpm',
    ['exec', 'turbo', 'run', ...args],
    {
      cwd: root,
      encoding: 'utf8',
      env: {
        ...process.env,
        CI: '1',
        NO_COLOR: '1',
        TURBO_TELEMETRY_DISABLED: '1',
      },
    },
  )

  const output = `${result.stdout ?? ''}${result.stderr ?? ''}`
  if (result.error) {
    throw result.error
  }
  if (expectFailure) {
    if (result.status === 0) {
      throw new Error(`Expected command to fail: turbo run ${args.join(' ')}\n${output}`)
    }
  } else if (result.status !== 0) {
    throw new Error(`Command failed: turbo run ${args.join(' ')}\n${output}`)
  }
  return output
}

function assert(condition, message, output) {
  if (!condition) {
    throw new Error(`${message}${output ? `\n\nCommand output:\n${output}` : ''}`)
  }
}

function assertFiles(paths, expected, output) {
  for (const path of paths) {
    assert(
      existsSync(path) === expected,
      `${expected ? 'Missing' : 'Unexpected'} build output: ${path.slice(root.length + 1)}`,
      output,
    )
  }
}

function section(title) {
  console.log(`\n## ${title}`)
}

function restoreSources() {
  writeFileSync(alphaSource, originalAlpha)
  writeFileSync(betaSource, originalBeta)
}

try {
  section('Selecting the prerequisite builds only the prerequisite')
  cleanOutputs()
  const prerequisiteOnly = runTurbo(['build', '--filter=@fixture/alpha'])
  console.log(prerequisiteOnly)
  assertFiles(alphaDistFiles, true, prerequisiteOnly)
  assertFiles(betaDistFiles, false, prerequisiteOnly)
  assert(
    !prerequisiteOnly.includes('@fixture/beta:build'),
    'Expected @fixture/beta to be skipped when selecting @fixture/alpha',
    prerequisiteOnly,
  )

  section('Selecting the dependent from clean outputs builds its prerequisite')
  cleanOutputs()
  const dependentFromClean = runTurbo(['build', '--filter=@fixture/beta'])
  console.log(dependentFromClean)
  assertFiles(alphaDistFiles, true, dependentFromClean)
  assertFiles(betaDistFiles, true, dependentFromClean)
  assert(
    dependentFromClean.includes('@fixture/alpha:build') &&
      dependentFromClean.includes('@fixture/beta:build'),
    'Expected both fixtures to build when selecting @fixture/beta',
    dependentFromClean,
  )

  section('Repeated builds restore cached outputs')
  rmSync(resolve(root, 'fixtures/alpha/dist'), { recursive: true, force: true })
  rmSync(resolve(root, 'fixtures/beta/dist'), { recursive: true, force: true })
  const cachedBuild = runTurbo(['build', '--filter=@fixture/beta'])
  console.log(cachedBuild)
  assert(
    /Cached:\s+2 cached, 2 total/.test(cachedBuild),
    'Expected both fixture builds to be cache hits',
    cachedBuild,
  )
  assertFiles(alphaDistFiles, true, cachedBuild)
  assertFiles(betaDistFiles, true, cachedBuild)

  section('Changing the prerequisite invalidates affected results')
  writeFileSync(
    alphaSource,
    `${originalAlpha}\nexport const fixtureCacheMarker = 'changed'\n`,
  )
  const invalidatedBuild = runTurbo(['build', '--filter=@fixture/beta'])
  console.log(invalidatedBuild)
  assert(
    invalidatedBuild.includes('@fixture/alpha:build: cache miss') &&
      invalidatedBuild.includes('@fixture/beta:build: cache miss'),
    'Expected the prerequisite change to invalidate both builds',
    invalidatedBuild,
  )
  restoreSources()

  section('Type checking both fixtures succeeds')
  const typecheck = runTurbo(['typecheck'])
  console.log(typecheck)
  assert(
    typecheck.includes('@fixture/alpha:typecheck: cache miss') &&
      typecheck.includes('@fixture/beta:typecheck: cache miss'),
    'Expected both fixture type checks to run',
    typecheck,
  )

  section('A deliberate type error fails type checking')
  writeFileSync(
    betaSource,
    `${originalBeta}\nexport const deliberateTypeError: number = 'not a number'\n`,
  )
  const failedTypecheck = runTurbo(['typecheck'], {
    expectFailure: true,
  })
  console.log(failedTypecheck)
  assert(
    failedTypecheck.includes('@fixture/beta:typecheck') &&
      /error TS\d+/.test(failedTypecheck),
    'Expected the dependent type check to report a TypeScript error',
    failedTypecheck,
  )
  restoreSources()

  section('Restored sources type-check successfully')
  const restoredTypecheck = runTurbo(['typecheck'])
  console.log(restoredTypecheck)
  assertFiles(alphaDistFiles, true, restoredTypecheck)
  assertFiles(betaDistFiles, true, restoredTypecheck)

  console.log('\nAll fixture workflow checks passed.')
} finally {
  restoreSources()
}
