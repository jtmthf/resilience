import { spawnSync } from 'node:child_process'
import { readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { stripVTControlCharacters } from 'node:util'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const alphaInternalSource = resolve(root, 'fixtures/alpha/src/internal.ts')
const alphaIndexSource = resolve(root, 'fixtures/alpha/src/index.ts')

const originalAlphaInternal = readFileSync(alphaInternalSource, 'utf8')
const originalAlphaIndex = readFileSync(alphaIndexSource, 'utf8')

function runPnpm(args, { expectFailure = false } = {}) {
  const result = spawnSync('pnpm', args, {
    cwd: root,
    encoding: 'utf8',
    env: {
      ...process.env,
      CI: '1',
      NO_COLOR: '1',
      TURBO_TELEMETRY_DISABLED: '1',
    },
  })

  const output = stripVTControlCharacters(`${result.stdout ?? ''}${result.stderr ?? ''}`)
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

function runTurbo(args, { expectFailure = false } = {}) {
  return runPnpm(['exec', 'turbo', 'run', ...args], { expectFailure })
}

function runPropertyTest({ expectFailure = false } = {}) {
  return runPnpm(
    [
      '--filter',
      '@fixture/alpha',
      'exec',
      'vitest',
      'run',
      'tests/join-tokens.property.test.ts',
      '--reporter=verbose',
    ],
    { expectFailure },
  )
}

function assert(condition, message, output) {
  if (!condition) {
    throw new Error(`${message}${output ? `\n\nCommand output:\n${output}` : ''}`)
  }
}

function section(title) {
  console.log(`\n## ${title}`)
}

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

function restoreSources() {
  writeFileSync(alphaInternalSource, originalAlphaInternal)
  writeFileSync(alphaIndexSource, originalAlphaIndex)
}

try {
  section('Package-selected tests run only the selected fixture')
  cleanOutputs()
  const alphaTests = runTurbo(['test', '--filter=@fixture/alpha', '--force'])
  console.log(alphaTests)
  assert(
    alphaTests.includes('@fixture/alpha:test') &&
      alphaTests.includes('tests/join-tokens.test.ts') &&
      alphaTests.includes('tests/join-tokens.property.test.ts') &&
      alphaTests.includes('tests/types.test.ts'),
    'Expected @fixture/alpha unit, property and type tests to run',
    alphaTests,
  )
  assert(
    !alphaTests.includes('@fixture/beta:test'),
    'Expected @fixture/beta tests to be skipped when selecting @fixture/alpha',
    alphaTests,
  )

  section('Selecting the dependent tests builds and crosses the dependency boundary')
  cleanOutputs()
  const betaTests = runTurbo(['test', '--filter=@fixture/beta', '--force'])
  console.log(betaTests)
  assert(
    betaTests.includes('@fixture/alpha:build') && betaTests.includes('@fixture/beta:test'),
    'Expected @fixture/beta tests to build @fixture/alpha first',
    betaTests,
  )
  assert(
    betaTests.includes('tests/alpha-integration.test.ts') &&
      betaTests.includes('tests/summarize-tokens.test.ts') &&
      betaTests.includes('tests/types.test.ts'),
    'Expected @fixture/beta unit, integration and type tests to run',
    betaTests,
  )
  assert(
    !betaTests.includes('@fixture/alpha:test'),
    'Expected @fixture/alpha tests to be skipped when selecting @fixture/beta',
    betaTests,
  )

  section('A deliberately failing property reports a seed and path that replay the same case')
  const brokenAlphaInternal = originalAlphaInternal.replace(
    'const trimmed = token.trim()',
    'const trimmed = token',
  )
  assert(
    brokenAlphaInternal !== originalAlphaInternal,
    'Expected the deliberate property regression to change fixtures/alpha/src/internal.ts',
  )
  writeFileSync(alphaInternalSource, brokenAlphaInternal)

  const failedProperty = runPropertyTest({ expectFailure: true })
  console.log(failedProperty)
  assert(
    failedProperty.includes('Property failed after') && failedProperty.includes('Counterexample:'),
    'Expected the property test to fail with a fast-check counterexample',
    failedProperty,
  )
  const seedMatch = failedProperty.match(/seed:\s*(-?\d+)/)
  const pathMatch = failedProperty.match(/path:\s*"([^"]*)"/)
  assert(
    seedMatch && pathMatch,
    'Expected the property failure to report both a seed and a path',
    failedProperty,
  )
  const [, seed] = seedMatch
  const [, replayPath] = pathMatch

  const replayedProperty = runPnpm(['replay:property', '--seed', seed, '--path', replayPath], {
    expectFailure: true,
  })
  console.log(replayedProperty)
  assert(
    replayedProperty.includes('Property failed after') &&
      replayedProperty.includes('Counterexample:') &&
      replayedProperty.includes(`seed: ${seed}`) &&
      replayedProperty.includes(`path: "${replayPath}"`),
    'Expected pnpm replay:property to replay the reported seed and path',
    replayedProperty,
  )
  restoreSources()

  const restoredProperty = runPropertyTest()
  console.log(restoredProperty)
  assert(
    restoredProperty.includes('tests/join-tokens.property.test.ts') &&
      restoredProperty.includes('passed'),
    'Expected the restored property test to pass',
    restoredProperty,
  )

  section('A type regression fails type validation')
  const regressedAlphaIndex = originalAlphaIndex.replace(
    'export function joinTokens(tokens: readonly string[]): string {',
    'export function joinTokens(tokens: string[]): string {',
  )
  assert(
    regressedAlphaIndex !== originalAlphaIndex,
    'Expected the deliberate type regression to change fixtures/alpha/src/index.ts',
  )
  writeFileSync(alphaIndexSource, regressedAlphaIndex)

  const failedTypecheck = runTurbo(['typecheck', '--filter=@fixture/alpha', '--force'], {
    expectFailure: true,
  })
  console.log(failedTypecheck)
  assert(
    failedTypecheck.includes('tests/types.test.ts') && /error TS\d+/.test(failedTypecheck),
    'Expected the type test to reject the regressed joinTokens declaration',
    failedTypecheck,
  )
  restoreSources()

  const restoredTypecheck = runTurbo(['typecheck', '--filter=@fixture/alpha', '--force'])
  console.log(restoredTypecheck)
  assert(
    restoredTypecheck.includes('@fixture/alpha:typecheck'),
    'Expected the restored fixture to type-check',
    restoredTypecheck,
  )

  section('Concurrency stress checks execute on repeated runs')
  const selectedStress = runTurbo(['stress', '--filter=@fixture/beta'])
  console.log(selectedStress)
  assert(
    selectedStress.includes('@fixture/beta:stress: cache bypass') &&
      selectedStress.includes('tests/concurrency.stress.test.ts') &&
      !selectedStress.includes('@fixture/alpha:stress'),
    'Expected stress selection to execute only @fixture/beta',
    selectedStress,
  )

  for (const run of [1, 2]) {
    const stress = runPnpm(['stress'])
    console.log(stress)
    assert(
      stress.includes('@fixture/alpha:stress: cache bypass') &&
        stress.includes('@fixture/beta:stress: cache bypass') &&
        stress.includes('tests/concurrency.stress.test.ts'),
      `Expected stress run ${run} to execute both fixture stress suites`,
      stress,
    )
  }

  section('All fixture tests pass after restoring the workspace')
  const allTests = runTurbo(['test', '--force'])
  console.log(allTests)
  assert(
    allTests.includes('@fixture/alpha:test') &&
      allTests.includes('@fixture/beta:test') &&
      allTests.includes('tests/join-tokens.test.ts') &&
      allTests.includes('tests/alpha-integration.test.ts'),
    'Expected all fixture tests to pass',
    allTests,
  )

  console.log('\nAll test workflow checks passed.')
} finally {
  restoreSources()
}
