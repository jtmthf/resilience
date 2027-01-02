import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { frontmatter } from 'fumadocs-core/content/md/frontmatter'
import { parse } from 'yaml'

export interface Release {
  readonly version: string
  /** The notes below the version heading of the changelog. */
  readonly notes: string
}

export interface PackageHistory {
  readonly package: string
  /** Newest version first. */
  readonly releases: readonly Release[]
}

type Ledger = Readonly<Record<string, { readonly dir: string; readonly intents?: string[] }>>

/** Reads the records that the release workflow writes. */
export class ReleaseRecords {
  readonly #changes: string
  readonly #repository: string
  readonly #ledger: Ledger

  constructor(repository: string) {
    this.#repository = repository
    this.#changes = join(repository, '.changeset')
    this.#ledger = parse(readFileSync(join(this.#changes, 'ledger.yaml'), 'utf8')) ?? {}
  }

  /** Whether readers can install what the repository documents. */
  availability(name: string, version: string): string {
    const release = this.#ledger[`${name}@${version}`]
    if (release === undefined) return 'not on npm yet'
    return this.#hasChangeSince(name, release.intents)
      ? 'with later changes that are not on npm yet'
      : 'on npm'
  }

  /** Every release in the ledger. Packages have their own versions, so each has its own history. */
  history(): PackageHistory[] {
    const packages = new Map<string, Release[]>()
    for (const [release, { dir }] of Object.entries(this.#ledger)) {
      const at = release.lastIndexOf('@')
      const [name, version] = [release.slice(0, at), release.slice(at + 1)]
      const releases = packages.get(name) ?? []
      releases.push({ version, notes: this.#notes(dir, version) })
      packages.set(name, releases)
    }
    return [...packages]
      .map(([name, releases]) => ({
        package: name,
        releases: releases.sort((left, right) => compareVersions(right.version, left.version)),
      }))
      .sort((left, right) => left.package.localeCompare(right.package, 'en'))
  }

  #notes(directory: string, version: string): string {
    const changelog = join(this.#repository, directory, 'CHANGELOG.md')
    const sections = existsSync(changelog)
      ? readFileSync(changelog, 'utf8').split(/^## /m).slice(1)
      : []
    const section = sections.find((text) => text.split('\n', 1)[0]?.trim() === version)
    const notes = section?.slice(section.indexOf('\n')).trim()
    if (notes === undefined || notes === '' || notes === version) {
      throw new Error(`${changelog}: the released version ${version} has no notes`)
    }
    return notes
  }

  /** The ledger lists the change records that a release consumed. */
  #hasChangeSince(name: string, consumed: readonly string[] = []): boolean {
    return readdirSync(this.#changes)
      .filter((file) => file.endsWith('.md') && !consumed.includes(file.slice(0, -3)))
      .some((file) => {
        const { data } = frontmatter(readFileSync(join(this.#changes, file), 'utf8'))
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

/** One heading for each release, with the same notes that the package ships. */
export function renderReleases(history: readonly PackageHistory[]): string {
  return history
    .map(({ package: name, releases }) => {
      const notes = releases.map(
        (release) =>
          `### ${name} ${release.version} [#${anchor(name)}-${anchor(release.version)}]\n\n` +
          release.notes.replace(/^### (.+)$/gm, '**$1**'),
      )
      return `## ${name} [#${anchor(name)}]\n\n${notes.join('\n\n')}`
    })
    .join('\n\n')
}

const anchor = (text: string): string =>
  text
    .toLowerCase()
    .replace(/^@[^/]+\//, '')
    .replace(/[^a-z0-9]+/g, '-')
