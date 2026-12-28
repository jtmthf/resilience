import { mkdirSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { parseArguments, type Selection } from './args.ts'
import { describeValue } from './describe.ts'
import { executeWorkload, type Workload } from './harness.ts'
import { workloads } from './workloads/index.ts'

export interface SavedFailure {
  readonly name: string
  readonly seed: bigint
  readonly report: string
}

export interface CliEnvironment {
  write(text: string): void
  writeError(text: string): void
  /** Keeps the report after the terminal is gone, and returns where. */
  saveFailure(failure: SavedFailure): string
}

const processEnvironment: CliEnvironment = {
  write(text: string): void {
    process.stdout.write(`${text}\n`)
  },
  writeError(text: string): void {
    process.stderr.write(`${text}\n`)
  },
  saveFailure({ name, seed, report }: SavedFailure): string {
    const directory = fileURLToPath(new URL('../failures/', import.meta.url))
    mkdirSync(directory, { recursive: true })
    const path = `${directory}${name}-${seed}.txt`
    writeFileSync(path, `${report}\n`)
    return path
  },
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : describeValue(error)
}

export function formatUsage(registry: readonly Workload[]): string {
  const list = registry
    .map(
      (workload) =>
        `  ${workload.name.padEnd(24)} ${workload.description} (minimum ${workload.minimum})`,
    )
    .join('\n')
  return `Usage: pnpm check:stress [workload ...] [--seed <unsigned 64-bit integer>]

Workloads:
${list}`
}

function selectWorkloads(
  registry: readonly Workload[],
  names: readonly string[],
): readonly Workload[] {
  if (names.length === 0) return registry
  const selected: Workload[] = []
  const seen = new Set<string>()
  for (const name of names) {
    if (seen.has(name)) throw new Error(`Workload ${name} was selected more than once`)
    seen.add(name)
    const workload = registry.find((candidate) => candidate.name === name)
    if (workload === undefined) throw new Error(`Unknown workload ${name}`)
    selected.push(workload)
  }
  return selected
}

export interface CliOptions {
  readonly environment?: CliEnvironment
  readonly registry?: readonly Workload[]
}

export async function runCli(argv: readonly string[], options: CliOptions = {}): Promise<number> {
  const environment = options.environment ?? processEnvironment
  const registry = options.registry ?? workloads
  let selection: Selection
  try {
    selection = parseArguments(argv)
  } catch (error) {
    environment.writeError(errorMessage(error))
    environment.writeError(formatUsage(registry))
    return 1
  }
  if (selection.help) {
    environment.write(formatUsage(registry))
    return 0
  }
  let selected: readonly Workload[]
  try {
    selected = selectWorkloads(registry, selection.names)
  } catch (error) {
    environment.writeError(errorMessage(error))
    return 1
  }
  let failed = false
  for (const workload of selected) {
    const seed = selection.seed ?? workload.seed
    const result = await executeWorkload(workload, { seed })
    if (result.ok) environment.write(result.output)
    else {
      environment.writeError(result.output)
      const path = environment.saveFailure({ name: workload.name, seed, report: result.output })
      environment.writeError(`Saved to ${path}`)
      failed = true
    }
  }
  return failed ? 1 : 0
}
