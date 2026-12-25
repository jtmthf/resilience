import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { cpSync, globSync, mkdirSync, mkdtempDisposableSync, readFileSync } from 'node:fs'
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

function assertMinimumVersion(label, actual) {
  const minimum = minimumVersions[label]
  assert.ok(
    compareVersions(actual, minimum) >= 0,
    `${label} ${actual} is older than the documented minimum ${minimum}`,
  )
}

function commandVersion(label, command) {
  try {
    return execFileSync(command, ['--version'], { encoding: 'utf8' }).trim()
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
  '@resilience/execution': ['.', './testing'],
  '@resilience/schedule': ['.', './testing'],
  '@resilience/time': ['.', './system', './testing'],
}

// Private packages compiled into the packages that import them.
const bundled = ['@resilience/decimal', '@resilience/subscription']

const readJson = (path) => JSON.parse(readFileSync(join(root, path), 'utf8'))
const production = globSync('packages/*/package.json', { cwd: root }).map(
  (path) => readJson(path).name,
)
assert.deepEqual(
  production.filter((name) => !Object.hasOwn(entryPoints, name) && !bundled.includes(name)),
  [],
  'Add new packages to entryPoints, or to bundled if they are never published',
)
assert.deepEqual(
  readJson('turbo.json').tasks['//#consumer'].dependsOn.toSorted(),
  Object.keys(entryPoints)
    .map((name) => name + '#build')
    .toSorted(),
  'turbo.json must build every package in entryPoints before the consumer task',
)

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
assertMinimumVersion('TypeScript', minimumTypescript)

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

function checkHostResult({ host, result, temporal }) {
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
    },
    host + ' packed smoke test',
  )
}

function reportHost({ host, version, result, expectsTemporal = true }) {
  assertMinimumVersion(host, version)
  checkHostResult({ host, result, temporal: expectsTemporal })
  const temporal = result.capabilities.temporal ? 'available' : 'unavailable'
  console.log(`${host} ${version} passed packed smoke test (Temporal ${temporal}).`)
}

function runCommandHost({ command, args, ...hostDetails }) {
  const output = execFileSync(command, args, {
    cwd: consumer.path,
    encoding: 'utf8',
  })
  const result = JSON.parse(output)
  reportHost({ ...hostDetails, result })
}

const nodeVersion = process.versions.node
const nodeMajor = Number.parseInt(nodeVersion.split('.')[0] ?? '0', 10)
runCommandHost({
  host: 'Node.js',
  command: process.execPath,
  args: ['portable-runner.mjs'],
  version: nodeVersion,
  expectsTemporal: nodeMajor >= 26,
})

runCommandHost({
  host: 'Bun',
  command: 'bun',
  args: ['portable-runner.mjs'],
  version: commandVersion('Bun', 'bun'),
})

const denoVersionOutput = commandVersion('Deno', 'deno')
const denoVersion = denoVersionOutput.match(/^deno (\S+)/)?.[1] ?? denoVersionOutput
runCommandHost({
  host: 'Deno',
  command: 'deno',
  args: ['run', 'portable-runner.mjs'],
  version: denoVersion,
})

const browser = await runInBrowser(consumer.path)
reportHost({ host: 'Chromium', version: browser.version, result: browser.result })
const edge = await runInEdge(consumer.path)
reportHost({
  host: 'workerd',
  version: edge.version.match(/workerd (\S+)/)?.[1] ?? edge.version,
  result: edge.result,
})

console.log('\nAll packed-consumer compatibility checks passed.')
