import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { frontmatter } from 'fumadocs-core/content/md/frontmatter'
import { parse } from 'yaml'

export interface PackageRelease {
  readonly package: string
  /** The notes below the version heading of the changelog. */
  readonly notes: string
}

export interface Release {
  readonly version: string
  readonly packages: readonly PackageRelease[]
}

/** Whether readers can install what the repository documents. */
export type Availability = 'released' | 'changed since its release' | 'not released yet'

/** Reads the records that the release workflow writes. */
export class ReleaseRecords {
  readonly #repository: string
  readonly #released: ReadonlySet<string>

  constructor(repository: string) {
    this.#repository = repository
    const ledger: unknown = parse(
      readFileSync(join(repository, '.changeset', 'ledger.yaml'), 'utf8'),
    )
    this.#released = new Set(Object.keys(ledger ?? {}))
  }

  availability(name: string, version: string): Availability {
    if (!this.#released.has(`${name}@${version}`)) return 'not released yet'
    return this.#hasPendingChange(name, version) ? 'changed since its release' : 'released'
  }

  /** Newest version first, and packages by name. A version that the ledger lacks is left out. */
  history(): Release[] {
    const versions = new Map<string, PackageRelease[]>()
    for (const directory of readdirSync(join(this.#repository, 'packages')).sort()) {
      const changelog = join(this.#repository, 'packages', directory, 'CHANGELOG.md')
      if (!existsSync(changelog)) continue
      const [title = '', ...sections] = readFileSync(changelog, 'utf8').split(/^## /m)
      const name = title.replace(/^# /, '').trim()
      for (const section of sections) {
        const [version = '', ...lines] = section.split('\n')
        if (!this.#released.has(`${name}@${version.trim()}`)) continue
        const notes = lines.join('\n').trim()
        if (notes === '') throw new Error(`${changelog}: ${version} has no notes`)
        const packages = versions.get(version.trim()) ?? []
        packages.push({ package: name, notes })
        versions.set(version.trim(), packages)
      }
    }
    return [...versions]
      .map(([version, packages]) => ({ version, packages }))
      .sort((left, right) => compareVersions(right.version, left.version))
  }

  /** The ledger lists the change records that each release consumed. */
  #hasPendingChange(name: string, version: string): boolean {
    const directory = join(this.#repository, '.changeset')
    const ledger: Record<string, { intents?: string[] }> = parse(
      readFileSync(join(directory, 'ledger.yaml'), 'utf8'),
    )
    const consumed = new Set(ledger[`${name}@${version}`]?.intents)
    return readdirSync(directory)
      .filter((file) => file.endsWith('.md') && !consumed.has(file.slice(0, -3)))
      .some((file) => {
        const { data } = frontmatter(readFileSync(join(directory, file), 'utf8'))
        const bump = (data as Record<string, string>)[name]
        return bump !== undefined && bump !== 'none'
      })
  }
}

/** Orders `1.10.0` after `1.9.0`, and a prerelease before its release. */
export function compareVersions(left: string, right: string): number {
  const [leftCore = '', leftTag] = left.split(/-(.*)/s)
  const [rightCore = '', rightTag] = right.split(/-(.*)/s)
  const byCore = leftCore.localeCompare(rightCore, 'en', { numeric: true })
  if (byCore !== 0) return byCore
  if (leftTag === undefined || rightTag === undefined) {
    return Number(leftTag === undefined) - Number(rightTag === undefined)
  }
  return leftTag.localeCompare(rightTag, 'en', { numeric: true })
}

/** One heading for each version, with the same notes that the packages ship. */
export function renderReleases(releases: readonly Release[]): string {
  return releases
    .map(({ version, packages }) => {
      const notes = packages.map(
        (release) =>
          `### ${release.package} ${version} [#${anchor(release.package)}-${anchor(version)}]\n\n` +
          release.notes.replace(/^### (.+)$/gm, '**$1**'),
      )
      return `## ${version} [#v${anchor(version)}]\n\n${notes.join('\n\n')}`
    })
    .join('\n\n')
}

const anchor = (text: string): string =>
  text
    .toLowerCase()
    .replace(/^@[^/]+\//, '')
    .replace(/[^a-z0-9]+/g, '-')
