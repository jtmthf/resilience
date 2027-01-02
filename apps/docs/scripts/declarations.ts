import { existsSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { API, SymbolFlags } from 'typescript/sync'
import type { ApiReference } from '../src/lib/api-schema.ts'
import { app, repository } from './paths.ts'

export interface ApiFacts {
  readonly package: string
  readonly version: string
  readonly entry: string
  /** The options, properties and methods that readers can use. */
  readonly members: readonly string[]
  /** The source file of the documented export, from the repository root, with its line. */
  readonly source: { readonly path: string; readonly line: number }
}

/**
 * Reads what the built package declares for a name that readers can import. The build then fails for
 * a page about an export that was renamed or removed, which type checks of examples cannot notice.
 */
export function readApi({ entry, names }: ApiReference, page: string): ApiFacts {
  const [, scope, name, subpath] = /^(@[^/]+)\/([^/]+)(?:\/(.+))?$/.exec(entry) ?? []
  const packageName = `${scope}/${name}`
  const directory = join(repository, 'packages', String(name))
  const manifest = JSON.parse(readFileSync(join(directory, 'package.json'), 'utf8'))
  const types = manifest.exports[subpath === undefined ? '.' : `./${subpath}`]?.types
  if (types === undefined) throw new Error(`${page}: ${packageName} has no entry point ${entry}`)
  const file = join(directory, types)
  if (!existsSync(file)) throw new Error(`${page}: ${entry} is not built. Run pnpm build first`)

  const api = new API()
  try {
    const snapshot = api.createSnapshot({
      openProjects: [join(app, 'tsconfig.json')],
      openFiles: [file],
    })
    const project = snapshot.getDefaultProjectForFile(file)
    const entryFile = project?.program.getSourceFile(file)
    const exported = entryFile && api.getSymbol(entryFile)?.getExports()
    if (!project || !exported) throw new Error(`${page}: cannot read the declarations of ${entry}`)
    const found = names.map((wanted) => {
      const symbol = [...exported.values()].find((candidate) => candidate.name === wanted)
      if (symbol === undefined) {
        const available = [...exported.values()].map((candidate) => candidate.name).sort()
        throw new Error(
          `${page}: ${entry} does not export ${wanted}. It exports ${available.join(', ')}`,
        )
      }
      const target =
        symbol.flags & SymbolFlags.Alias ? project.checker.getAliasedSymbol(symbol) : symbol
      const declaration = (target.valueDeclaration ?? target.declarations[0])?.resolve(project)
      if (declaration === undefined) throw new Error(`${page}: ${wanted} has no declaration`)
      return declaration
    })
    const [main] = found
    if (main === undefined) throw new Error(`${page}: names no export`)
    return {
      package: packageName,
      version: manifest.version,
      entry,
      members: found.flatMap((node) => membersOf(node.getText())),
      source: sourceOf({
        directory,
        declared: main.getSourceFile().fileName,
        name: names[0],
        page,
      }),
    }
  } finally {
    api.close()
  }
}

/** The build writes one member for each line with two spaces in front. Private ones start with `#`. */
function membersOf(declaration: string): string[] {
  const names = [...declaration.matchAll(/^ {2}(?:readonly |get )?(\w+)[?(<:]/gm)].map(
    ([, name = '']) => name,
  )
  return [...new Set(names)].filter((name) => name !== 'constructor')
}

/** Packages ship one module for each source file, so a declaration names its source. */
function sourceOf(from: {
  readonly directory: string
  readonly declared: string
  readonly name: string
  readonly page: string
}): ApiFacts['source'] {
  const module = relative(join(from.directory, 'dist'), from.declared).replace(/\.d\.ts$/, '.ts')
  const path = join(from.directory, 'src', module)
  if (!existsSync(path)) throw new Error(`${from.page}: ${from.name} has no source at ${path}`)
  const lines = readFileSync(path, 'utf8').split('\n')
  const line = lines.findIndex((text) =>
    new RegExp(`^export (?:abstract )?(?:async )?\\w+ ${from.name}\\b`).test(text),
  )
  if (line === -1) throw new Error(`${from.page}: cannot find ${from.name} in ${path}`)
  return { path: relative(repository, path), line: line + 1 }
}
