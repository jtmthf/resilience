import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative, resolve, sep } from 'node:path'
import { assert, root, run, runPnpm, section } from './packed-consumer-harness.mjs'

const expectedTarballFiles = ['dist/index.d.ts', 'dist/index.js', 'package.json']
const excludedDirectoryNames = new Set(['.git', 'node_modules', '.turbo', 'coverage'])
const unreachableRegistry = 'http://127.0.0.1:1'

function runGit(args, options) {
  return run('git', args, options)
}

function copyWorkspace(sourceDir, destination) {
  cpSync(sourceDir, destination, {
    recursive: true,
    filter(source) {
      const relativePath = relative(sourceDir, source)
      if (!relativePath) {
        return true
      }

      const parts = relativePath.split(sep)
      if (parts.some((part) => excludedDirectoryNames.has(part))) {
        return false
      }

      const name = parts.at(-1)
      return name !== '.DS_Store' && !name.endsWith('.tgz') && !name.startsWith('pnpm-debug.log')
    },
  })
}

function commitAll(workspaceDir, message) {
  runGit(['add', '-A'], { cwd: workspaceDir })
  runGit(['commit', '-qm', message], { cwd: workspaceDir })
}

function withIsolatedWorkspace(scenario, sourceRoot = root) {
  const tempRoot = mkdtempSync(join(tmpdir(), 'resilience-release-rehearsal-'))
  const workspaceDir = resolve(tempRoot, 'workspace')
  mkdirSync(workspaceDir)

  try {
    copyWorkspace(sourceRoot, workspaceDir)
    rmSync(resolve(workspaceDir, '.changeset'), { recursive: true, force: true })
    runGit(['init', '-q'], { cwd: workspaceDir })
    runGit(['config', 'user.email', 'release-rehearsal@example.invalid'], { cwd: workspaceDir })
    runGit(['config', 'user.name', 'Release Rehearsal'], { cwd: workspaceDir })
    commitAll(workspaceDir, 'Rehearsal baseline')
    return scenario({ tempRoot, workspaceDir })
  } finally {
    rmSync(tempRoot, { recursive: true, force: true })
  }
}

function withSeededCheckout(scenario) {
  const seededRoot = mkdtempSync(join(tmpdir(), 'resilience-release-seeded-'))
  try {
    copyWorkspace(root, seededRoot)
    const changesetDir = resolve(seededRoot, '.changeset')
    rmSync(changesetDir, { recursive: true, force: true })
    mkdirSync(changesetDir)
    writeFileSync(
      resolve(changesetDir, 'historical-change.md'),
      '---\n"@fixture/alpha": patch\n---\n\nHistorical change\n',
    )
    writeFileSync(
      resolve(changesetDir, 'ledger.yaml'),
      '"@fixture/alpha@0.0.1":\n  dir: fixtures/alpha\n  intents:\n    - historical-change\n',
    )
    return scenario(seededRoot)
  } finally {
    rmSync(seededRoot, { recursive: true, force: true })
  }
}

function fixtureManifestPath(workspaceDir, name) {
  return resolve(workspaceDir, 'fixtures', name, 'package.json')
}

function readFixtureManifest(workspaceDir, name) {
  return JSON.parse(readFileSync(fixtureManifestPath(workspaceDir, name), 'utf8'))
}

function writeFixtureManifest(workspaceDir, name, manifest) {
  writeFileSync(fixtureManifestPath(workspaceDir, name), `${JSON.stringify(manifest, null, 2)}\n`)
}

function readChangelog(workspaceDir, name) {
  const path = resolve(workspaceDir, 'fixtures', name, 'CHANGELOG.md')
  return existsSync(path) ? readFileSync(path, 'utf8') : null
}

function readIntents(workspaceDir) {
  const directory = resolve(workspaceDir, '.changeset')
  if (!existsSync(directory)) {
    return []
  }
  return readdirSync(directory)
    .filter((name) => name.endsWith('.md'))
    .sort()
}

function recordChange(workspaceDir, name, bump, summary) {
  const recorded = runPnpm(['change', '--bump', bump, '--summary', summary, `@fixture/${name}`], {
    cwd: workspaceDir,
  })
  console.log(recorded.output)
  const intents = readIntents(workspaceDir)
  assert(
    intents.length === 1,
    `Expected one recorded change intent after recording @fixture/${name}`,
    recorded.output,
  )
  return intents[0].replace(/\.md$/, '')
}

function assertIntentNames(workspaceDir, intentFile, name, bump, summary) {
  const content = readFileSync(resolve(workspaceDir, '.changeset', `${intentFile}.md`), 'utf8')
  assert(
    content.includes(`"@fixture/${name}": ${bump}`) && content.includes(summary),
    `Expected intent ${intentFile}.md to name @fixture/${name} with a ${bump} bump and summary`,
    content,
  )
}

function assertLedger(workspaceDir, name, version, intentFile) {
  const ledgerPath = resolve(workspaceDir, '.changeset', 'ledger.yaml')
  assert(existsSync(ledgerPath), `Expected pnpm version -r to write ${ledgerPath}`)
  const ledger = readFileSync(ledgerPath, 'utf8')
  assert(
    ledger.includes(`"@fixture/${name}@${version}":`) &&
      ledger.includes(`dir: fixtures/${name}`) &&
      ledger.includes(`- ${intentFile}`),
    `Expected the ledger to record @fixture/${name}@${version} consuming ${intentFile}`,
    ledger,
  )
}

function assertConsumedIntent(workspaceDir, intentFile, output) {
  assert(
    !existsSync(resolve(workspaceDir, '.changeset', `${intentFile}.md`)),
    `Expected consumed intent ${intentFile}.md to be removed`,
    output,
  )
}

function packFixture(workspaceDir, artifactsDir, name) {
  const outPath = resolve(artifactsDir, `fixture-${name}.tgz`)
  const packed = runPnpm(['--filter', `@fixture/${name}`, 'pack', '--out', outPath, '--json'], {
    cwd: workspaceDir,
  })

  let parsed
  try {
    parsed = JSON.parse(packed.stdout)
  } catch (error) {
    throw new Error(`Could not parse pnpm pack JSON for @fixture/${name}:\n${packed.output}`, {
      cause: error,
    })
  }

  assert(existsSync(outPath), `Expected pnpm pack to create ${outPath}`, packed.output)
  assert(parsed.name === `@fixture/${name}`, `Expected packed name @fixture/${name}`, packed.output)

  const files = parsed.files.map((file) => file.path).sort()
  assert(
    JSON.stringify(files) === JSON.stringify(expectedTarballFiles),
    `Expected @fixture/${name} tarball to contain ${expectedTarballFiles.join(', ')}; received ${files.join(', ')}`,
    packed.output,
  )

  return parsed
}

function assertPackagedVersion(tarball, name, version, output) {
  assert(
    tarball.manifest?.name === `@fixture/${name}` && tarball.manifest?.version === version,
    `Expected packed @fixture/${name} to be version ${version}`,
    output,
  )
}

function rehearseDependentOnly(sourceRoot) {
  withIsolatedWorkspace(({ tempRoot, workspaceDir }) => {
    section('Rehearsing a change to the dependent fixture only')
    const summary = 'Rehearse a dependent-only change'
    const intentFile = recordChange(workspaceDir, 'beta', 'patch', summary)
    assertIntentNames(workspaceDir, intentFile, 'beta', 'patch', summary)
    commitAll(workspaceDir, 'Rehearse dependent-only change intent')

    const status = runPnpm(['change', 'status'], { cwd: workspaceDir })
    console.log(status.output)
    assert(
      status.output.includes('@fixture/beta: 0.1.0 → 0.1.1 (patch, via intent)'),
      'Expected the release plan to bump only @fixture/beta',
      status.output,
    )
    assert(
      !status.output.includes('@fixture/alpha:'),
      'Expected the prerequisite @fixture/alpha to stay out of the release plan',
      status.output,
    )

    const versioned = runPnpm(['version', '-r'], { cwd: workspaceDir })
    console.log(versioned.output)

    const alphaManifest = readFixtureManifest(workspaceDir, 'alpha')
    const betaManifest = readFixtureManifest(workspaceDir, 'beta')
    assert(alphaManifest.version === '0.1.0', 'Expected @fixture/alpha version to remain fixed')
    assert(betaManifest.version === '0.1.1', 'Expected @fixture/beta to bump to 0.1.1')
    assert(
      betaManifest.dependencies?.['@fixture/alpha'] === 'workspace:^',
      'Expected the workspace dependency shorthand to stay unchanged',
    )

    const alphaChangelog = readChangelog(workspaceDir, 'alpha')
    assert(
      alphaChangelog === null,
      'Expected the prerequisite changelog to remain unchanged',
      alphaChangelog ?? undefined,
    )
    const betaChangelog = readChangelog(workspaceDir, 'beta')
    assert(
      betaChangelog?.includes('## 0.1.1') &&
        betaChangelog.includes('### Patch Changes') &&
        betaChangelog.includes(summary),
      'Expected @fixture/beta CHANGELOG.md to record the 0.1.1 patch change',
      betaChangelog ?? undefined,
    )

    assertConsumedIntent(workspaceDir, intentFile, versioned.output)
    assertLedger(workspaceDir, 'beta', '0.1.1', intentFile)

    const artifactsDir = resolve(tempRoot, 'artifacts')
    mkdirSync(artifactsDir)
    const alphaPack = packFixture(workspaceDir, artifactsDir, 'alpha')
    const betaPack = packFixture(workspaceDir, artifactsDir, 'beta')
    assertPackagedVersion(alphaPack, 'alpha', '0.1.0', JSON.stringify(alphaPack))
    assertPackagedVersion(betaPack, 'beta', '0.1.1', JSON.stringify(betaPack))
    assert(
      betaPack.manifest.dependencies?.['@fixture/alpha'] === '^0.1.0',
      'Expected the packed dependent range to resolve to ^0.1.0',
      JSON.stringify(betaPack),
    )

    commitAll(workspaceDir, 'Apply dependent-only release')
    const repeated = runPnpm(['version', '-r'], { cwd: workspaceDir })
    console.log(repeated.output)
    assert(
      repeated.output.includes('No pending changes'),
      'Expected the consumed intent to produce no second release',
      repeated.output,
    )
  }, sourceRoot)
}

function rehearsePrerequisiteUpdate(sourceRoot) {
  withIsolatedWorkspace(({ tempRoot, workspaceDir }) => {
    section('Rehearsing a prerequisite update and dependent range propagation')
    const summary = 'Rehearse a prerequisite change'
    const intentFile = recordChange(workspaceDir, 'alpha', 'minor', summary)
    assertIntentNames(workspaceDir, intentFile, 'alpha', 'minor', summary)
    commitAll(workspaceDir, 'Rehearse prerequisite change intent')

    const status = runPnpm(['change', 'status'], { cwd: workspaceDir })
    console.log(status.output)
    assert(
      status.output.includes('@fixture/alpha: 0.1.0 → 0.2.0 (minor, via intent)') &&
        status.output.includes('@fixture/beta: 0.1.0 → 0.1.1 (patch, via dependencies)'),
      'Expected the prerequisite bump to propagate a patch bump to the dependent',
      status.output,
    )

    const versioned = runPnpm(['version', '-r'], { cwd: workspaceDir })
    console.log(versioned.output)

    const alphaManifest = readFixtureManifest(workspaceDir, 'alpha')
    const betaManifest = readFixtureManifest(workspaceDir, 'beta')
    assert(alphaManifest.version === '0.2.0', 'Expected @fixture/alpha to bump to 0.2.0')
    assert(betaManifest.version === '0.1.1', 'Expected @fixture/beta to propagate to 0.1.1')
    assert(
      betaManifest.dependencies?.['@fixture/alpha'] === 'workspace:^',
      'Expected the workspace dependency shorthand to stay unchanged in the manifest',
    )

    const alphaChangelog = readChangelog(workspaceDir, 'alpha')
    assert(
      alphaChangelog?.includes('## 0.2.0') &&
        alphaChangelog.includes('### Minor Changes') &&
        alphaChangelog.includes(summary),
      'Expected @fixture/alpha CHANGELOG.md to record the 0.2.0 minor change',
      alphaChangelog ?? undefined,
    )
    const betaChangelog = readChangelog(workspaceDir, 'beta')
    assert(
      betaChangelog?.includes('## 0.1.1') &&
        betaChangelog.includes('Updated dependencies') &&
        betaChangelog.includes('@fixture/alpha@0.2.0'),
      'Expected @fixture/beta CHANGELOG.md to record the propagated dependency update',
      betaChangelog ?? undefined,
    )

    assertConsumedIntent(workspaceDir, intentFile, versioned.output)
    assertLedger(workspaceDir, 'alpha', '0.2.0', intentFile)

    const artifactsDir = resolve(tempRoot, 'artifacts')
    mkdirSync(artifactsDir)
    const alphaPack = packFixture(workspaceDir, artifactsDir, 'alpha')
    const betaPack = packFixture(workspaceDir, artifactsDir, 'beta')
    assertPackagedVersion(alphaPack, 'alpha', '0.2.0', JSON.stringify(alphaPack))
    assertPackagedVersion(betaPack, 'beta', '0.1.1', JSON.stringify(betaPack))
    assert(
      betaPack.manifest.dependencies?.['@fixture/alpha'] === '^0.2.0',
      'Expected the packed dependent range to follow the prerequisite to ^0.2.0',
      JSON.stringify(betaPack),
    )
    console.log(
      'Packed prerequisite and dependent tarballs carry the propagated versions and range.',
    )
  }, sourceRoot)
}

function rehearsePublicReleaseSelection(sourceRoot) {
  withIsolatedWorkspace(({ workspaceDir }) => {
    section('Public release selection excludes fixtures and safely does nothing')
    const alphaSummary = 'Fixture alpha selection rehearsal'
    const betaSummary = 'Fixture beta selection rehearsal'
    runPnpm(['change', '--bump', 'minor', '--summary', alphaSummary, '@fixture/alpha'], {
      cwd: workspaceDir,
    })
    runPnpm(['change', '--bump', 'patch', '--summary', betaSummary, '@fixture/beta'], {
      cwd: workspaceDir,
    })
    const intents = readIntents(workspaceDir)
    assert(intents.length === 2, 'Expected change intents for both fixtures', intents.join(', '))
    commitAll(workspaceDir, 'Rehearse fixture change intents')

    const checked = runPnpm(['change', 'check'], { cwd: workspaceDir })
    console.log(checked.output)
    assert(
      checked.output.includes('Checked 2 pending change intents'),
      'Expected pnpm change check to validate both fixture intents',
      checked.output,
    )

    for (const name of ['alpha', 'beta']) {
      const manifest = readFixtureManifest(workspaceDir, name)
      delete manifest.private
      writeFixtureManifest(workspaceDir, name, manifest)
    }
    commitAll(workspaceDir, 'Make fixtures publishable in the selection rehearsal copy')

    const versioned = runPnpm(['run', '--silent', 'release:version'], { cwd: workspaceDir })
    console.log(versioned.output)
    for (const name of ['alpha', 'beta']) {
      const manifest = readFixtureManifest(workspaceDir, name)
      assert(
        manifest.version === '0.1.0',
        `Expected public version selection to leave @fixture/${name} fixed`,
      )
      assert(
        readChangelog(workspaceDir, name) === null,
        `Expected public version selection not to write @fixture/${name} changelog`,
      )
    }
    assert(
      readIntents(workspaceDir).length === 2,
      'Expected public version selection to leave fixture intents unconsumed',
    )
    assert(
      !existsSync(resolve(workspaceDir, '.changeset', 'ledger.yaml')),
      'Expected public version selection not to write a release ledger',
    )
    const versionStatus = runGit(['status', '--porcelain'], { cwd: workspaceDir })
    assert(
      versionStatus.stdout.trim() === '',
      'Expected public version selection to leave the rehearsal workspace clean',
      versionStatus.output,
    )

    const selected = runPnpm(
      ['list', '--recursive', '--depth', '-1', '--filter', './packages/*', '--json'],
      { cwd: workspaceDir },
    )
    assert(
      selected.stdout.trim() === '[]',
      'Expected the public package selector to match no fixture packages',
      selected.output,
    )

    const published = runPnpm(
      [
        'run',
        '--silent',
        'release:publish',
        '--dry-run',
        '--json',
        '--registry',
        unreachableRegistry,
      ],
      { cwd: workspaceDir, env: { NODE_AUTH_TOKEN: '' } },
    )
    console.log(published.output)
    let summary
    try {
      summary = JSON.parse(published.stdout)
    } catch (error) {
      throw new Error(`Could not parse pnpm publish JSON:\n${published.output}`, { cause: error })
    }
    assert(
      Array.isArray(summary) && summary.length === 0,
      'Expected public publication selection to contain no packages',
      published.output,
    )
    const publishStatus = runGit(['status', '--porcelain'], { cwd: workspaceDir })
    assert(
      publishStatus.stdout.trim() === '',
      'Expected the publication rehearsal to leave the rehearsal workspace clean',
      publishStatus.output,
    )
  }, sourceRoot)
}

section('Build fixtures for packed release rehearsals')
const build = runPnpm(['build'])
console.log(build.output)

section('Pre-existing change intents and ledger are excluded from rehearsals')
withSeededCheckout((seededRoot) => {
  rehearseDependentOnly(seededRoot)
  rehearsePrerequisiteUpdate(seededRoot)
  rehearsePublicReleaseSelection(seededRoot)
})

console.log('\nAll release workflow checks passed.')
