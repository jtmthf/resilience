import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { cpSync, mkdirSync, mkdtempDisposableSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { runInBrowser } from './portable-hosts/browser.mjs'
import { runInEdge } from './portable-hosts/edge.mjs'

const root = resolve(import.meta.dirname, '..')
const require = createRequire(import.meta.url)

const minimumVersions = {
  'Node.js': '24.24.0',
  Bun: '1.5.0',
  Deno: '2.9.9',
  Chromium: '161.0.8219.4',
  workerd: '1.20261216.1',
  TypeScript: '7.0.2',
}

function numericVersion(value) {
  const match = String(value).match(/\d+(?:\.\d+)*/)
  return (match?.[0] ?? '0').split('.').map((part) => Number.parseInt(part, 10))
}

function compareVersions(left, right) {
  const a = numericVersion(left)
  const b = numericVersion(right)
  for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
    const difference = (a[index] ?? 0) - (b[index] ?? 0)
    if (difference !== 0) {
      return difference
    }
  }
  return 0
}

function assertMinimumVersion(label, actual, minimum) {
  assert.ok(
    compareVersions(actual, minimum) >= 0,
    `${label} ${actual} is older than the documented minimum ${minimum}`,
  )
}

function commandVersion(label, command, args) {
  try {
    return execFileSync(command, args, { encoding: 'utf8' }).trim()
  } catch (error) {
    throw new Error(
      `Missing required ${label} executable "${command}". Install the minimum version documented in docs/compatibility.md.\n${error.message}`,
      { cause: error },
    )
  }
}

using consumer = mkdtempDisposableSync(join(tmpdir(), 'resilience-consumer-'))
cpSync(join(import.meta.dirname, 'packed-consumer'), consumer.path, { recursive: true })
mkdirSync(join(consumer.path, 'artifacts'))

const packedFiles = {
  '@fixture/alpha': [
    'dist/compat.d.ts',
    'dist/compat.js',
    'dist/index.d.ts',
    'dist/index.js',
    'package.json',
  ],
  '@fixture/beta': ['dist/index.d.ts', 'dist/index.js', 'package.json'],
  '@resilience/cancellation': ['dist/index.d.ts', 'dist/index.js', 'package.json'],
  '@resilience/schedule': [
    'README.md',
    'dist/index.d.ts',
    'dist/index.js',
    'dist/random.d.ts',
    'dist/testing.d.ts',
    'dist/testing.js',
    'package.json',
  ],
  '@resilience/time': [
    'dist/index.d.ts',
    'dist/index.js',
    'dist/instants.js',
    'dist/sleep.js',
    'dist/system.d.ts',
    'dist/system.js',
    'dist/testing.d.ts',
    'dist/testing.js',
    'dist/timers.d.ts',
    'package.json',
  ],
}

function pack(name) {
  const tarball = `${name.slice(1).replace('/', '-')}.tgz`
  const file = join(consumer.path, 'artifacts', tarball)
  const output = execFileSync('pnpm', ['--filter', name, 'pack', '--out', file, '--json'], {
    cwd: root,
    encoding: 'utf8',
  })
  const { files, manifest } = JSON.parse(output)
  assert.equal(manifest.name, name)
  assert.deepEqual(
    files.map(({ path }) => path).sort(),
    packedFiles[name],
    `${manifest.name} tarball contents`,
  )
  return manifest
}

const alpha = pack('@fixture/alpha')
const beta = pack('@fixture/beta')
const time = pack('@resilience/time')
const schedule = pack('@resilience/schedule')
const cancellation = pack('@resilience/cancellation')
for (const core of [alpha, time, schedule, cancellation]) {
  assert.deepEqual(
    core.dependencies ?? {},
    {},
    `${core.name} has no third-party runtime dependencies`,
  )
}
assert.deepEqual(beta.dependencies, { '@fixture/alpha': `^${alpha.version}` })

const options = { cwd: consumer.path, stdio: 'inherit' }
execFileSync('pnpm', ['install', '--offline'], options)
execFileSync(process.execPath, ['runtime.mjs'], options)

const currentTsc = join(
  dirname(
    createRequire(join(root, 'fixtures/alpha/package.json')).resolve('typescript/package.json'),
  ),
  'lib/tsc.js',
)
const minimumTsc = join(dirname(require.resolve('typescript-min/package.json')), 'lib/tsc.js')

function typescriptVersion(tsc) {
  return execFileSync(process.execPath, [tsc, '--version'], { encoding: 'utf8' }).trim()
}

const currentTypescript = typescriptVersion(currentTsc)
const minimumTypescript = typescriptVersion(minimumTsc)
assertMinimumVersion('TypeScript minimum', minimumTypescript, minimumVersions.TypeScript)

function typecheck(tsc, config) {
  execFileSync(process.execPath, [tsc, '--project', join(consumer.path, config)], {
    cwd: consumer.path,
    stdio: 'inherit',
  })
}

for (const config of [
  'tsconfig.es-only.json',
  'tsconfig.host.json',
  'tsconfig.capability-declarations.json',
]) {
  typecheck(currentTsc, config)
  typecheck(minimumTsc, config)
}
console.log(
  `Packed declarations type-checked with ${currentTypescript} and ${minimumTypescript} (ES-only, host-typed and capability declaration consumers).`,
)

const expectedResult = {
  scenario: {
    joinTokens: ['Hello World', '', '', 'Mixed case Multi   space Tokens'],
    summarizeTokens: ['[Hello World]', '(none)', '(none)', '[Mixed case Multi   space Tokens]'],
    durations: {
      exact: [
        '5400000000000',
        '100000000',
        '1500000',
        '11156590815779536817356800000000000',
        '1100000000',
        '3333333333',
        '0',
      ],
      exchange: {
        iso: 'PT24H0.000000001S',
        json: '"PT1H30M"',
        hours: '9007199254740994',
      },
      halfEven: ['0', '2', '2', '4'],
      rejected: [
        'RangeError',
        'RangeError',
        'RangeError',
        'RangeError',
        'RangeError',
        'TypeError',
        'TypeError',
      ],
    },
    deadlines: {
      relative: '5',
      absoluteAfterCorrection: '5',
      nested: '2',
      expired: '0',
      expiredTarget: '0',
      boundaryTarget: '0',
      unlimited: true,
      unlimitedRemaining: true,
      unlimitedCombinations: true,
      mixedTimeline: 'RangeError',
    },
    randomness: {
      system: { inRange: true, varies: true },
      // The published reference sequences in packages/schedule/README.md.
      seeded: {
        0: [
          0.8833108082136426, 0.43152799704850997, 0.026433771592597743, 0.9708819781538285,
          0.10634669156721244,
        ],
        1: [
          0.5665615751722809, 0.7457817572627011, 0.9710027535867962, 0.4443592170557721,
          0.44426470082635805,
        ],
        1234567: [
          0.3500795420214081, 0.17364409667091263, 0.5322073040624192, 0.24900765738229136,
          0.889529490618583,
        ],
        '18446744073709551615': [
          0.8939429202831845, 0.9125972035944532, 0.21948196289526756, 0.4262344494451664,
          0.7055706489695709,
        ],
      },
      interleaved: [0.8833108082136426, 0.8833108082136426, 0.43152799704850997],
      scripted: [0, 0.9999999999999999],
      exhausted: 'Error',
      repeated: [0.5, 0.5],
      rejected: ['RangeError', 'RangeError', 'RangeError', 'TypeError', 'RangeError'],
    },
    signals: {
      aborted: true,
      events: 1,
      falsyReasonPreserved: true,
      firstReason: 'first',
      idleAborted: false,
      preAbortedReason: 'pre-first',
    },
    cancellation: {
      codes: ['ERR_CANCELLED', 'ERR_SCOPE_DISPOSED'],
      parentFirst: 'parent',
      falsyReason: true,
      nativeDefault: 'AbortError',
      descendants: ['left', 'left'],
      isolated: [false, false],
      competing: ['first', 'first'],
      disposed: ['ScopeDisposedError', 'ScopeDisposedError', 'ScopeDisposedError'],
      result: 'done',
      failure: false,
      skipped: ['pre-cancelled', 0],
      stress: { settled: true, released: true, parentActive: true, listeners: 0, timers: 0 },
    },
    monotonic: {
      advanced: true,
      finite: true,
      nonDecreasing: true,
      nonNegative: true,
    },
    systemClock: {
      advanced: true,
      elapsedMatches: true,
      nonDecreasing: true,
      wallEpochAligned: true,
      wallMatchesHost: true,
      independentTimelineRejected: true,
    },
    timers: {
      events: ['zero', 'ten'],
      preAbortedSleepStartedTimer: false,
      sleepCancelled: true,
      sleepPreAborted: true,
      zeroSleepAsync: true,
    },
    virtualTime: {
      events: ['A@5', 'B@5', 'C@5', 'later@8', 'slept@12', 'slept again@14'],
      pending: [1, 0],
      abortReason: false,
      runaway: ['ExecutionLimitError', '30', 10, 1],
      wall: '3',
    },
    disposalHook: {
      disposed: true,
      events: ['hook'],
    },
    capabilities: {
      abortSignalAny: true,
      disposableStack: true,
      disposalHook: true,
      monotonicPerformance: true,
      timers: true,
    },
  },
  using: {
    normal: ['body', 'using'],
    failure: ['throwing', 'error', 'expected'],
    scope: [false, 'ERR_SCOPE_DISPOSED'],
  },
}

const expectedTemporal = {
  available: true,
  unavailableConversionThrows: false,
  arithmeticNanoseconds: '10800000000000',
  duration: 'PT1H30M',
  durationRoundTrip: true,
  instantEpochNanoseconds: '0',
  instantRoundTrip: true,
}

const expectedUnavailableTemporal = {
  available: false,
  unavailableConversionThrows: true,
}

const expectedTimeTemporal = {
  available: true,
  arithmetic: '5400000000000',
  durationNativeType: true,
  durationRoundTrip: true,
  microsecondsNanoseconds: '1000',
  maxDurationRoundTrip: true,
  negativeRejected: 'RangeError',
  calendarRejected: ['RangeError', 'RangeError', 'RangeError', 'RangeError'],
  outOfRangeRejected: 'RangeError',
  nonNativeRejected: ['TypeError', 'TypeError'],
  instantNativeType: true,
  instantRoundTrip: true,
  instantEpochNanoseconds: '-123456789',
  instantOutOfRangeRejected: ['RangeError', 'RangeError'],
  monotonicExcluded: true,
}

const expectedUnavailableTimeTemporal = {
  available: false,
  arithmetic: '5400000000000',
  conversionUnavailable: 'Error',
  fromTemporalUnavailable: 'Error',
  instantConversionUnavailable: 'Error',
}

function comparableResult(result) {
  const copy = structuredClone(result)
  delete copy.scenario.temporal
  delete copy.scenario.timeTemporal
  delete copy.scenario.capabilities.temporal
  return copy
}

function parseScenarioOutput(output, label) {
  try {
    return JSON.parse(output.trim())
  } catch (error) {
    throw new Error(`${label} did not produce a JSON scenario result:\n${output}`, {
      cause: error,
    })
  }
}

function checkHostResult(host, result, expectsTemporal) {
  const temporal = result.scenario.temporal
  assert.equal(
    result.scenario.capabilities.temporal,
    temporal.available,
    `${host} temporal capability marker`,
  )
  assert.deepEqual(
    temporal,
    expectsTemporal ? expectedTemporal : expectedUnavailableTemporal,
    `${host} Temporal behavior`,
  )
  assert.deepEqual(
    result.scenario.timeTemporal,
    expectsTemporal ? expectedTimeTemporal : expectedUnavailableTimeTemporal,
    `${host} time Temporal behavior`,
  )
  assert.deepEqual(
    comparableResult(result),
    expectedResult,
    `${host} produced different observable shared-capability results`,
  )
}

function reportHost(host, version, result, expectsTemporal) {
  assertMinimumVersion(host, version, minimumVersions[host])
  checkHostResult(host, result, expectsTemporal)
  const temporal = result.scenario.temporal.available ? 'available' : 'unavailable'
  console.log(
    `${host} ${version} matched portable shared-capability behavior (Temporal ${temporal}).`,
  )
}

function runCommandHost(host, command, args, version, expectsTemporal) {
  const output = execFileSync(command, args, {
    cwd: consumer.path,
    encoding: 'utf8',
  })
  const result = parseScenarioOutput(output, `${host} ${version}`)
  reportHost(host, version, result, expectsTemporal)
}

const nodeVersion = process.versions.node
const nodeMajor = Number.parseInt(nodeVersion.split('.')[0] ?? '0', 10)
runCommandHost('Node.js', process.execPath, ['portable-runner.mjs'], nodeVersion, nodeMajor >= 26)

const bunVersion = commandVersion('Bun', 'bun', ['--version'])
runCommandHost('Bun', 'bun', ['portable-runner.mjs'], bunVersion, true)

const denoVersionOutput = commandVersion('Deno', 'deno', ['--version'])
const denoVersion = denoVersionOutput.match(/^deno (\S+)/)?.[1] ?? denoVersionOutput
runCommandHost('Deno', 'deno', ['run', 'portable-runner.mjs'], denoVersion, true)

const browser = await runInBrowser(consumer.path)
reportHost(
  'Chromium',
  browser.version.match(/Chromium (\S+)/)?.[1] ?? browser.version,
  browser.result,
  true,
)

const edge = await runInEdge(consumer.path)
reportHost('workerd', edge.version.match(/workerd (\S+)/)?.[1] ?? edge.version, edge.result, true)

console.log('\nAll packed-consumer compatibility checks passed.')
