import { spawnSync } from 'node:child_process'
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { stripVTControlCharacters } from 'node:util'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const templateDir = resolve(root, 'scripts/packed-consumer')
const dependencyFields = [
  'dependencies',
  'devDependencies',
  'optionalDependencies',
  'peerDependencies',
]
const expectedTarballFiles = ['dist/index.d.ts', 'dist/index.js', 'package.json']

let consumerRoot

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

function run(command, args, { cwd = root } = {}) {
  const result = spawnSync(command, args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      CI: '1',
      NO_COLOR: '1',
      TURBO_TELEMETRY_DISABLED: '1',
    },
  })

  if (result.error) {
    throw result.error
  }

  const stdout = stripVTControlCharacters(result.stdout ?? '')
  const stderr = stripVTControlCharacters(result.stderr ?? '')
  const output = `${stdout}${stderr}`
  if (result.status !== 0) {
    throw new Error(`Command failed: ${command} ${args.join(' ')}\n${output}`)
  }
  return { output, stdout }
}

function runPnpm(args, options) {
  return run('pnpm', args, options)
}

function runNode(args, options) {
  return run(process.execPath, args, options)
}

function assert(condition, message, output) {
  if (!condition) {
    throw new Error(`${message}${output ? `\n\nCommand output:\n${output}` : ''}`)
  }
}

function section(title) {
  console.log(`\n## ${title}`)
}

function assertUsableDependencyRange(range, label) {
  assert(typeof range === 'string' && range.length > 0, `${label} has no version range`)
  assert(
    !/^(?:workspace|catalog|file|link):/.test(range) && !range.includes('workspace:'),
    `${label} retains a workspace-only reference: ${range}`,
  )
  assert(
    /^(?:\^|~)?\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(range),
    `${label} is not a usable semver range: ${range}`,
  )
}

function packFixture(name, consumerDir) {
  const outPath = resolve(consumerDir, 'artifacts', `fixture-${name}.tgz`)
  const { stdout } = runPnpm(['--filter', `@fixture/${name}`, 'pack', '--out', outPath, '--json'])

  let packed
  try {
    packed = JSON.parse(stdout)
  } catch (error) {
    throw new Error(`Could not parse pnpm pack JSON for @fixture/${name}:\n${stdout}`, {
      cause: error,
    })
  }

  assert(existsSync(outPath), `Expected pnpm pack to create ${outPath}`, stdout)
  assert(
    realpathSync(packed.filename) === realpathSync(outPath),
    `Expected pnpm pack to report the tarball at ${outPath}`,
    stdout,
  )
  assert(packed.name === `@fixture/${name}`, `Expected packed name @fixture/${name}`, stdout)
  assert(
    packed.manifest?.name === `@fixture/${name}`,
    `Expected packed manifest name @fixture/${name}`,
    stdout,
  )

  const files = packed.files.map((file) => file.path).sort()
  assert(
    JSON.stringify(files) === JSON.stringify(expectedTarballFiles),
    `Expected @fixture/${name} tarball to contain only ${expectedTarballFiles.join(', ')}; received ${files.join(', ')}`,
    stdout,
  )

  for (const field of dependencyFields) {
    const declared = packed.manifest[field]
    if (!declared) {
      continue
    }
    for (const [dependency, range] of Object.entries(declared)) {
      assertUsableDependencyRange(range, `@fixture/${name} packed ${field}.${dependency}`)
    }
  }

  return packed
}

function createConsumer(consumerRoot) {
  const consumerDir = resolve(consumerRoot, 'consumer')
  cpSync(templateDir, consumerDir, { recursive: true })
  mkdirSync(resolve(consumerDir, 'artifacts'), { recursive: true })
  return consumerDir
}

try {
  section('Pack the built fixtures with complete manifests')
  cleanOutputs()
  const build = runPnpm(['build'])
  console.log(build.output)

  consumerRoot = mkdtempSync(join(tmpdir(), 'resilience-packed-consumer-'))
  const consumerDir = createConsumer(consumerRoot)
  const alphaPack = packFixture('alpha', consumerDir)
  const betaPack = packFixture('beta', consumerDir)
  console.log(`@fixture/alpha -> ${alphaPack.files.map((file) => file.path).join(', ')}`)
  console.log(`@fixture/beta -> ${betaPack.files.map((file) => file.path).join(', ')}`)

  const alphaVersion = alphaPack.manifest.version
  const alphaDependencies = alphaPack.manifest.dependencies ?? {}
  assert(
    Object.keys(alphaDependencies).length === 0,
    `Expected @fixture/alpha to have no packed runtime dependencies: ${JSON.stringify(alphaDependencies)}`,
  )
  const alphaRange = betaPack.manifest.dependencies?.['@fixture/alpha']
  assertUsableDependencyRange(alphaRange, '@fixture/beta packed dependencies.@fixture/alpha')
  assert(
    alphaRange === `^${alphaVersion}` ||
      alphaRange === `~${alphaVersion}` ||
      alphaRange === alphaVersion,
    `Expected @fixture/beta's packed dependency on @fixture/alpha to match ${alphaVersion}; received ${alphaRange}`,
  )

  section('Install both packed fixtures in an isolated consumer outside the workspace')
  const realRoot = realpathSync(root)
  const realConsumerDir = realpathSync(consumerDir)
  assert(
    realConsumerDir !== realRoot && !realConsumerDir.startsWith(`${realRoot}${sep}`),
    `Expected the consumer to live outside the workspace: ${realConsumerDir}`,
  )
  const install = runPnpm(['install', '--offline'], { cwd: consumerDir })
  console.log(install.output)

  const lockfile = readFileSync(resolve(consumerDir, 'pnpm-lock.yaml'), 'utf8')
  assert(
    !lockfile.includes('workspace:') && !lockfile.includes('link:'),
    'Expected the consumer lockfile to avoid workspace and link references',
    lockfile,
  )
  assert(
    lockfile.includes('fixture-alpha.tgz') && lockfile.includes('fixture-beta.tgz'),
    'Expected the consumer lockfile to resolve both packed tarballs',
    lockfile,
  )

  const alphaInstalledDir = realpathSync(resolve(consumerDir, 'node_modules/@fixture/alpha'))
  const betaInstalledDir = realpathSync(resolve(consumerDir, 'node_modules/@fixture/beta'))
  for (const [label, installedDir] of [
    ['@fixture/alpha', alphaInstalledDir],
    ['@fixture/beta', betaInstalledDir],
  ]) {
    assert(
      installedDir.startsWith(`${realConsumerDir}${sep}`),
      `Expected ${label} to resolve inside the consumer directory: ${installedDir}`,
    )
    assert(
      !installedDir.startsWith(`${realRoot}${sep}`),
      `Expected ${label} not to resolve inside the workspace: ${installedDir}`,
    )
  }

  const installedBetaManifest = JSON.parse(
    readFileSync(resolve(betaInstalledDir, 'package.json'), 'utf8'),
  )
  assert(
    installedBetaManifest.dependencies?.['@fixture/alpha'] === alphaRange,
    'Expected the installed @fixture/beta manifest to keep its packed dependency range',
  )

  const resolvedAlpha = runNode(
    ['--input-type=module', '-e', "console.log(import.meta.resolve('@fixture/alpha'))"],
    { cwd: betaInstalledDir },
  )
  const resolvedAlphaEntry = realpathSync(fileURLToPath(resolvedAlpha.stdout.trim()))
  assert(
    resolvedAlphaEntry === resolve(alphaInstalledDir, 'dist/index.js'),
    `Expected @fixture/beta to resolve @fixture/alpha from the packed installation: ${resolvedAlphaEntry}`,
    resolvedAlpha.output,
  )
  console.log(`@fixture/beta resolves @fixture/alpha -> ${resolvedAlphaEntry}`)

  section('Public ESM imports execute and undeclared entry points are inaccessible')
  const runtime = runNode(['runtime.mjs'], { cwd: consumerDir })
  console.log(runtime.output)
  assert(
    runtime.output.includes('Packed consumer runtime checks passed.'),
    'Expected the packed consumer runtime checks to pass',
    runtime.output,
  )

  section('TypeScript resolves the packed declarations and rejects undeclared entry points')
  const typecheck = runPnpm(
    [
      '--dir',
      resolve(root, 'fixtures/alpha'),
      'exec',
      'tsc',
      '--project',
      resolve(consumerDir, 'tsconfig.json'),
    ],
    { cwd: root },
  )
  console.log(typecheck.output)
  assert(
    typecheck.output.trim().length === 0,
    'Expected TypeScript to report no errors',
    typecheck.output,
  )

  console.log('\nAll packed consumer checks passed.')
} finally {
  if (consumerRoot) {
    rmSync(consumerRoot, { recursive: true, force: true })
  }
}
