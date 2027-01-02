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
    expect(page).toContain('### @x/beta 1.10.0 [#beta-1-10-0]\n\n- Beta ten.')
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

  it('tells whether readers can install what a page documents', () => {
    const pending = (name: string, bump: string) => `---\n'@x/${name}': ${bump}\n---\n\nChange.\n`
    const records = repository({
      ...files,
      '.changeset/used-alpha.md': pending('alpha', 'minor'),
      '.changeset/internal.md': pending('alpha', 'none'),
      '.changeset/new.md': pending('beta', 'patch'),
    })
    expect(records.availability('@x/alpha', '1.10.0')).toBe('on npm')
    expect(records.availability('@x/beta', '1.10.0')).toBe(
      'with later changes that are not on npm yet',
    )
    expect(records.availability('@x/gamma', '0.1.0')).toBe('not on npm yet')
  })
})

describe('declarations', () => {
  it('come from the built package, with a link to the line of the source', () => {
    const facts = readApi({ entry: '@resiliencejs/policies/next', names: ['timeout'] }, 'page')
    expect(facts.declarations).toBe('export declare function timeout(limit: TimeoutLimit): Policy;')
    const source = readFileSync(join(import.meta.dirname, '../../..', facts.source.path), 'utf8')
    expect(source.split('\n')[facts.source.line - 1]).toMatch(/^export function timeout\(/)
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
  it('show a caller who hears before the work stops', async () => {
    const recording = await recordings['late-read']?.()
    expect(recording?.spans).toEqual([
      { name: 'Caller waits', from: 0, to: 2_000 },
      { name: 'Request runs', from: 0, to: 2_400 },
    ])
    expect(recording?.events.map(({ at }) => at)).toEqual([0, 2_000, 2_000, 2_400])
    expect(recording?.events[2]?.text).toBe(
      'The caller gets “No answer yet”. The request is still running.',
    )
  })

  it('show one request for each customer, even when one reader leaves', async () => {
    const recording = await recordings['shared-refresh']?.()
    expect(recording?.spans).toEqual([
      { name: 'Read A waits', from: 0, to: 100 },
      { name: 'Request for 7 runs', from: 0, to: 200 },
      { name: 'Read C waits', from: 0, to: 200 },
      { name: 'Request for 42 runs', from: 0, to: 300 },
      { name: 'Read B waits', from: 0, to: 300 },
    ])
    expect(recording?.events[0]?.text).toContain('Requests sent: 2')
    expect(recording?.events[1]?.text).toContain('The request for 42 is still running')
    expect(recording?.events.at(-1)?.text).toContain('Requests sent: 2')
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
