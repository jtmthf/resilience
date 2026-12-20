import { spawnSync } from 'node:child_process'
import { readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { stripVTControlCharacters } from 'node:util'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const alphaInternalSource = resolve(root, 'fixtures/alpha/src/internal.ts')
const alphaIndexSource = resolve(root, 'fixtures/alpha/src/index.ts')
const betaInternalSource = resolve(root, 'fixtures/beta/src/internal.ts')

const originalAlphaInternal = readFileSync(alphaInternalSource, 'utf8')
const originalAlphaIndex = readFileSync(alphaIndexSource, 'utf8')
const originalBetaInternal = readFileSync(betaInternalSource, 'utf8')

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
  writeFileSync(betaInternalSource, originalBetaInternal)
}

function extractPropertyFailure(output) {
  const normalized = output.replace(/^@\S+: /gm, '')
  const seed = normalized.match(/seed:\s*(-?\d+)/)?.[1]
  const path = normalized.match(/path:\s*"([^"]*)"/)?.[1]
  const counterexample = normalized.match(/Counterexample:\s*([\s\S]*?)\nShrunk/)?.[1]?.trim()
  return { seed, path, counterexample }
}

function extractStressMarkers(output) {
  return {
    alpha: [...output.matchAll(/alpha stress run marker: ([A-Za-z0-9-]+)/g)].map(
      (match) => match[1],
    ),
    beta: [...output.matchAll(/beta stress run marker: ([A-Za-z0-9-]+)/g)].map((match) => match[1]),
  }
}

try {
  section('Package-selected tests skip the unselected fixture')
  cleanOutputs()
  const brokenBetaInternal = originalBetaInternal.replace('return `[${text}]`', 'return `${text}`')
  assert(
    brokenBetaInternal !== originalBetaInternal,
    'Expected the deliberate dependent regression to change fixtures/beta/src/internal.ts',
  )
  writeFileSync(betaInternalSource, brokenBetaInternal)
  const alphaOnlyTests = runTurbo(['test', '--filter=@fixture/alpha', '--force'])
  console.log(alphaOnlyTests)
  const selectedDependentTests = runTurbo(['test', '--filter=@fixture/beta', '--force'], {
    expectFailure: true,
  })
  console.log(selectedDependentTests)
  restoreSources()

  section('Selecting the dependent tests builds its prerequisite from clean outputs')
  cleanOutputs()
  const betaTests = runTurbo(['test', '--filter=@fixture/beta', '--force'])
  console.log(betaTests)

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

  const failedProperty = runTurbo(['test', '--filter=@fixture/alpha', '--force'], {
    expectFailure: true,
  })
  console.log(failedProperty)
  const reportedFailure = extractPropertyFailure(failedProperty)
  assert(
    reportedFailure.seed && reportedFailure.path && reportedFailure.counterexample,
    'Expected the property failure to report a seed, path and counterexample',
    failedProperty,
  )

  const replayedProperty = runPnpm(
    ['replay:property', '--seed', reportedFailure.seed, '--path', reportedFailure.path],
    { expectFailure: true },
  )
  console.log(replayedProperty)
  const replayedFailure = extractPropertyFailure(replayedProperty)
  assert(
    replayedFailure.seed === reportedFailure.seed &&
      replayedFailure.path === reportedFailure.path &&
      replayedFailure.counterexample === reportedFailure.counterexample,
    'Expected pnpm replay:property to replay the reported seed, path and counterexample',
    replayedProperty,
  )

  section('Dependent tests observe the prerequisite through its built package')
  const failedDependentTests = runTurbo(['test', '--filter=@fixture/beta', '--force'], {
    expectFailure: true,
  })
  console.log(failedDependentTests)
  restoreSources()

  section('Restored fixture tests pass')
  const restoredAlphaTests = runTurbo(['test', '--filter=@fixture/alpha', '--force'])
  console.log(restoredAlphaTests)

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
  restoreSources()

  const restoredTypecheck = runTurbo(['typecheck', '--filter=@fixture/alpha', '--force'])
  console.log(restoredTypecheck)

  section('Concurrency stress checks execute on repeated runs')
  const selectedStress = runTurbo(['stress', '--filter=@fixture/beta'])
  console.log(selectedStress)
  const selectedMarkers = extractStressMarkers(selectedStress)
  assert(
    selectedMarkers.beta.length > 0 && selectedMarkers.alpha.length === 0,
    'Expected stress selection to execute only @fixture/beta',
    selectedStress,
  )

  const repeatedMarkers = []
  for (const run of [1, 2]) {
    const stress = runPnpm(['stress'])
    console.log(stress)
    const markers = extractStressMarkers(stress)
    assert(
      markers.alpha.length > 0 && markers.beta.length > 0,
      `Expected stress run ${run} to execute both fixture stress suites`,
      stress,
    )
    repeatedMarkers.push(markers)
  }
  assert(
    repeatedMarkers[0]?.alpha[0] !== repeatedMarkers[1]?.alpha[0] &&
      repeatedMarkers[0]?.beta[0] !== repeatedMarkers[1]?.beta[0],
    'Expected repeated stress runs to produce distinct execution markers',
    JSON.stringify(repeatedMarkers),
  )

  section('All fixture tests pass after restoring the workspace')
  const allTests = runTurbo(['test', '--force'])
  console.log(allTests)

  console.log('\nAll test workflow checks passed.')
} finally {
  restoreSources()
}
