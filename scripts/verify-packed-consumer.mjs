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

const entryPoints = {
  '@fixture/alpha': ['.', './compat'],
  '@fixture/beta': ['.'],
  '@resilience/cancellation': ['.'],
  '@resilience/schedule': ['.', './testing'],
  '@resilience/time': ['.', './system', './testing'],
}

function pack(name, entries) {
  const file = join(consumer.path, 'artifacts', name.slice(1).replace('/', '-') + '.tgz')
  const output = execFileSync('pnpm', ['--filter', name, 'pack', '--out', file, '--json'], {
    cwd: root,
    encoding: 'utf8',
  })
  const { files, manifest } = JSON.parse(output)
  assert.equal(manifest.name, name)
  assert.deepEqual(Object.keys(manifest.exports).sort(), entries, name + ' public entry points')
  const paths = new Set(files.map(({ path }) => path))
  for (const path of paths) {
    assert.match(
      path,
      /^(package\.json|README\.md|dist\/.+\.(d\.ts|js))$/,
      name + ' unexpected file',
    )
  }
  for (const entry of entries) {
    for (const key of ['types', 'import']) {
      const target = manifest.exports[entry][key]
      assert.ok(paths.has(target.slice(2)), name + ' missing ' + target)
    }
  }
  return manifest
}

const manifests = Object.entries(entryPoints).map(([name, entries]) => pack(name, entries))
const alpha = manifests.find(({ name }) => name === '@fixture/alpha')
for (const manifest of manifests) {
  const expected =
    manifest.name === '@fixture/beta' ? { '@fixture/alpha': '^' + alpha.version } : {}
  assert.deepEqual(manifest.dependencies ?? {}, expected, manifest.name + ' runtime dependencies')
}

const options = { cwd: consumer.path, stdio: 'inherit' }
execFileSync('pnpm', ['install', '--offline'], options)
execFileSync(process.execPath, ['runtime.mjs'], options)
execFileSync(process.execPath, ['isolated.mjs'], options)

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

function checkHostResult(host, result, temporal) {
  assert.deepEqual(
    result,
    {
      capabilities: {
        abortSignalAny: true,
        disposableStack: true,
        disposalHook: true,
        monotonicPerformance: true,
        timers: true,
        temporal,
      },
      signals: {
        aborted: true,
        events: 1,
        falsyReasonPreserved: true,
        firstReason: 'first',
        idleAborted: false,
        preAbortedReason: 'pre-first',
      },
      using: {
        normal: ['body', 'using'],
        failure: ['throwing', 'error', 'expected'],
        scope: [false, 'ERR_SCOPE_DISPOSED'],
      },
      events: ['hook'],
      tokens: '[Hello World]',
      random: 'number',
      seeded: 'number',
      sharedDuration: true,
      runaway: { instant: 7, executed: 5, pending: 1, remaining: 0 },
      order: { capFirst: 110, capLast: 100, resetFirst: [10, 'stop'], resetLast: [10, 10] },
      // Seed 0 draws 0.88331… and 0.43152… against 1000 and 2000 ns.
      execution: {
        success: [
          [0, 883],
          [883, 863],
          [1746, 'stop'],
        ],
        cancelled: [
          [0, 883],
          [500, 'parent'],
        ],
        expired: [
          [0, 883],
          [883, 863],
          [1200, 'ERR_DEADLINE_EXCEEDED'],
        ],
        independent: [
          [0, 566],
          [566, 1491],
          [2057, 'stop'],
        ],
      },
      schedule: {
        interleaved: [
          ['PT0.883S', 'PT0.35S'],
          ['PT0.431S', 'PT0.173S'],
          ['stop', 'stop'],
        ],
        fresh: 'PT0.883S',
      },
    },
    host + ' packed smoke test',
  )
}

function reportHost(host, version, result, expectsTemporal) {
  assertMinimumVersion(host, version, minimumVersions[host])
  checkHostResult(host, result, expectsTemporal)
  const temporal = result.capabilities.temporal ? 'available' : 'unavailable'
  console.log(`${host} ${version} passed packed smoke test (Temporal ${temporal}).`)
}

function runCommandHost(host, command, args, version, expectsTemporal) {
  const output = execFileSync(command, args, {
    cwd: consumer.path,
    encoding: 'utf8',
  })
  const result = JSON.parse(output)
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
reportHost('Chromium', browser.version, browser.result, true)
const edge = await runInEdge(consumer.path)
reportHost('workerd', edge.version.match(/workerd (\S+)/)?.[1] ?? edge.version, edge.result, true)

console.log('\nAll packed-consumer compatibility checks passed.')
