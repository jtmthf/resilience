import { globSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { frontmatter } from 'fumadocs-core/content/md/frontmatter'
import { z } from 'zod'
import { apiSchema } from '../src/lib/api-schema.ts'
import { asTargetEntry } from '../src/lib/target-entry.ts'
import { readApi } from './declarations.ts'
import { app, generated, repository } from './paths.ts'
import { recordings } from './record.ts'
import { ReleaseRecords, renderReleases } from './releases.ts'

// Writes the facts that pages include, from the built packages and the release records.

function write(path: string, content: string): void {
  const file = join(generated, path)
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, `${content.trimEnd()}\n`)
}

rmSync(generated, { recursive: true, force: true })

const releases = new ReleaseRecords(repository)
write('releases.mdx', renderReleases(releases.history()))

const versions = globSync('packages/*/package.json', { cwd: repository })
  .sort()
  .map((path) => JSON.parse(readFileSync(join(repository, path), 'utf8')))
  .filter((manifest) => manifest.private !== true)
  .map(({ name, version }) => `- ${name} ${version}`)
write('versions.md', `## Package versions\n\n${versions.join('\n')}`)

for (const [name, record] of Object.entries(recordings)) {
  write(`recordings/${name}.json`, JSON.stringify(await record(), undefined, 2))
}

const revision = process.env['VERCEL_GIT_COMMIT_SHA'] ?? 'main'
for (const path of globSync('content/reference/*.mdx', { cwd: app })) {
  const { data, content } = frontmatter(readFileSync(join(app, path), 'utf8'))
  const { success, data: metadata } = z.object({ api: apiSchema }).safeParse(data)
  if (!success) {
    throw new Error(`${path}: a reference page needs \`api\` with an \`entry\` and \`names\``)
  }
  const { api } = metadata
  const facts = readApi(api, path)
  const missing = facts.members.filter((member) => !new RegExp(`\\b${member}\\b`).test(content))
  if (missing.length > 0) {
    throw new Error(`${path}: say what ${missing.join(', ')} of ${api.entry} does`)
  }
  const url = `https://github.com/jtmthf/resilience/blob/${revision}/${facts.source.path}#L${facts.source.line}`
  write(
    `api/${api.names[0]}.mdx`,
    `Import it from \`${asTargetEntry(facts.entry)}\`, or [read the source](${url}).`,
  )
}
