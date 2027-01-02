import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { readApi } from '../scripts/declarations.ts'
import { recordings } from '../scripts/record.ts'
import { ReleaseRecords, renderReleases } from '../scripts/releases.ts'
import { lastModified } from '../src/lib/last-modified.ts'

describe('release history', () => {
  const repositories: string[] = []
  afterEach(() => {
    for (const path of repositories.splice(0)) rmSync(path, { recursive: true })
  })

  function repository(files: Record<string, string>): ReleaseRecords {
    const root = mkdtempSync(join(tmpdir(), 'releases-'))
    repositories.push(root)
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(join(root, path, '..'), { recursive: true })
      writeFileSync(join(root, path), content)
    }
    return new ReleaseRecords(root)
  }

  const ledger = ['alpha@1.9.0', 'alpha@1.10.0', 'beta@1.10.0', 'alpha@1.10.0-rc.1']
    .map((release) => {
      const [name] = release.split('@')
      return `'@x/${release}':\n  dir: packages/${name}\n  intents: [used-${name}]\n`
    })
    .join('')
  const files = {
    '.changeset/ledger.yaml': ledger,
    'packages/alpha/CHANGELOG.md':
      '# @x/alpha\n\n## 2.0.0\n\n- Not released.\n\n## 1.10.0\n\n### Minor Changes\n\n- Ten.\n\n## 1.10.0-rc.1\n\n- Candidate.\n\n## 1.9.0\n\n- Nine.\n',
    'packages/beta/CHANGELOG.md': '# @x/beta\n\n## 1.10.0\n\n- Beta ten.\n',
    'packages/gamma/package.json': '{}',
  }

  it('lists the newest version of each package first, and nothing unreleased', () => {
    const history = repository(files).history()
    expect(
      history.map((entry) => [entry.package, entry.releases.map(({ version }) => version)]),
    ).toEqual([
      ['@x/alpha', ['1.10.0', '1.10.0-rc.1', '1.9.0']],
      ['@x/beta', ['1.10.0']],
    ])
    const page = renderReleases(history)
    expect(page).toContain('### beta 1.10.0 [!toc] [#beta-1-10-0]\n\n- Beta ten.')
    expect(page).not.toContain('Not released')
  })

  it.each([
    ['an empty section', '# @x/beta\n\n## 1.10.0\n'],
    ['no section', '# @x/beta\n'],
  ])('names the changelog of a release with %s', (_case, changelog) => {
    const records = repository({ ...files, 'packages/beta/CHANGELOG.md': changelog })
    expect(() => records.history()).toThrow(
      /beta\/CHANGELOG\.md: the released version 1\.10\.0 has no notes/,
    )
  })
})

describe('declarations', () => {
  it('come from the built package, with a link to the line of the source', () => {
    const facts = readApi(
      { entry: '@resiliencejs/policies/next', names: ['retry', 'RetryOptions'] },
      'page',
    )
    expect(facts.members).toEqual(['retries', 'delay', 'shouldRetry'])
    const source = readFileSync(join(import.meta.dirname, '../../..', facts.source.path), 'utf8')
    expect(source.split('\n')[facts.source.line - 1]).toMatch(/^export function retry\(/)
  })

  it('leave out what readers cannot use', () => {
    const facts = readApi({ entry: '@resiliencejs/sync', names: ['Singleflight'] }, 'page')
    expect(facts.members).toEqual(['size', 'pending', 'closed', 'run', 'close'])
  })

  it('name the page and the alternatives for an export that is gone', () => {
    expect(() =>
      readApi({ entry: '@resiliencejs/policies/next', names: ['deadline'] }, 'content/x.mdx'),
    ).toThrow(
      /^content\/x\.mdx: @resiliencejs\/policies\/next does not export deadline\. It exports .*timeout/,
    )
  })
})

describe('recordings', () => {
  it('show a second try that answers after the first one hung', async () => {
    const recording = await recordings['retry-slow-read']?.()
    expect(recording?.spans).toEqual([
      { name: 'Caller waits', from: 0, to: 2_400 },
      { name: 'Try 1', from: 0, to: 2_000 },
      { name: 'Try 2', from: 2_100, to: 2_400 },
    ])
  })

  it('show a caller who hears before the work stops', async () => {
    const recording = await recordings['late-report']?.()
    expect(recording?.spans).toEqual([
      { name: 'Caller waits', from: 0, to: 2_000 },
      { name: 'Work runs', from: 0, to: 2_400 },
    ])
    expect(recording?.events[1]?.text).toBe(
      'The caller hears “Still working on it”. The work is still running.',
    )
  })

  it('show one request for each customer, even when one caller leaves', async () => {
    const recording = await recordings['shared-refresh']?.()
    expect(recording?.spans).toEqual([
      { name: 'Caller A', from: 0, to: 100 },
      { name: 'Request for 42', from: 0, to: 300 },
      { name: 'Caller B', from: 0, to: 300 },
      { name: 'Caller C', from: 0, to: 200 },
      { name: 'Request for 7', from: 0, to: 200 },
    ])
    expect(recording?.events[0]?.text).toContain('Requests sent: 2')
    expect(recording?.events[1]?.text).toContain('The request for 42 is still running')
  })
})

describe('the day a page changed', () => {
  it('is that of its last commit, and unknown without one', () => {
    const root = mkdtempSync(join(tmpdir(), 'dates-'))
    try {
      const git = (...parameters: string[]) =>
        execFileSync('git', ['-c', 'user.name=x', '-c', 'user.email=x@x.test', ...parameters], {
          cwd: root,
          env: { ...process.env, GIT_COMMITTER_DATE: '2026-05-04T10:00:00Z' },
        })
      git('init', '-q')
      writeFileSync(join(root, 'page.mdx'), 'Text')
      git('add', '.')
      git('commit', '-q', '--no-gpg-sign', '-m', 'Add')
      expect(lastModified('page.mdx', root)).toEqual(new Date('2026-05-04T10:00:00Z'))
      expect(lastModified('other.mdx', root)).toBeUndefined()
    } finally {
      rmSync(root, { recursive: true })
    }
  })
})
