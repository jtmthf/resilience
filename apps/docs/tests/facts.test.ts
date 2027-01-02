import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { readApi } from '../scripts/declarations.ts'
import { recordings } from '../scripts/record.ts'
import { ReleaseRecords, renderReleases } from '../scripts/releases.ts'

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
    .map((release) => `'@x/${release}':\n  intents: [used-${release.split('@')[0]}]\n`)
    .join('')
  const files = {
    '.changeset/ledger.yaml': ledger,
    'packages/alpha/CHANGELOG.md':
      '# @x/alpha\n\n## 2.0.0\n\n- Not released.\n\n## 1.10.0\n\n### Minor Changes\n\n- Ten.\n\n## 1.10.0-rc.1\n\n- Candidate.\n\n## 1.9.0\n\n- Nine.\n',
    'packages/beta/CHANGELOG.md': '# @x/beta\n\n## 1.10.0\n\n- Beta ten.\n',
    'packages/gamma/package.json': '{}',
  }

  it('lists the newest version first, with its packages together and nothing unreleased', () => {
    const history = repository(files).history()
    expect(history.map(({ version }) => version)).toEqual(['1.10.0', '1.10.0-rc.1', '1.9.0'])
    expect(history[0]?.packages.map((release) => release.package)).toEqual(['@x/alpha', '@x/beta'])
    const page = renderReleases(history)
    expect(page).toContain('## 1.10.0 [#v1-10-0]')
    expect(page).toContain('### @x/beta 1.10.0 [#beta-1-10-0]\n\n- Beta ten.')
    expect(page).not.toContain('Not released')
  })

  it('names the changelog of a release without notes', () => {
    const records = repository({
      ...files,
      'packages/beta/CHANGELOG.md': '# @x/beta\n\n## 1.10.0\n',
    })
    expect(() => records.history()).toThrow(/beta\/CHANGELOG\.md: 1\.10\.0 has no notes/)
  })

  it('tells whether readers can install what a page documents', () => {
    const pending = (name: string, bump: string) => `---\n'@x/${name}': ${bump}\n---\n\nChange.\n`
    const records = repository({
      ...files,
      '.changeset/used-alpha.md': pending('alpha', 'minor'),
      '.changeset/internal.md': pending('alpha', 'none'),
      '.changeset/new.md': pending('beta', 'patch'),
    })
    expect(records.availability('@x/alpha', '1.10.0')).toBe('released')
    expect(records.availability('@x/beta', '1.10.0')).toBe('changed since its release')
    expect(records.availability('@x/gamma', '0.1.0')).toBe('not released yet')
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
    expect(recording?.events.map(({ at }) => at)).toEqual([0, 2_000, 2_400])
  })

  it('show one request for two reads, of which one leaves', async () => {
    const recording = await recordings['shared-refresh']?.()
    expect(recording?.spans).toEqual([
      { name: 'First read waits', from: 0, to: 100 },
      { name: 'Request runs', from: 0, to: 300 },
      { name: 'Second read waits', from: 0, to: 300 },
    ])
    expect(recording?.events.at(-1)?.text).toContain('Requests sent: 1')
  })
})
