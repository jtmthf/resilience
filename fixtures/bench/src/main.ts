// Compares the libraries in every scenario, or in those named as arguments. --allocation skips the timing.
import { execFileSync } from 'node:child_process'
import { cpus, release } from 'node:os'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { scenarios } from './scenarios.ts'

const ROUNDS = 3
const measurePath = fileURLToPath(new URL('measure.ts', import.meta.url))

interface Case {
  readonly scenario: string
  readonly library: string
}

/**
 * Returns nanoseconds per operation, or bytes for `heap`. A process for each case keeps one library's garbage and JIT feedback out of another's result.
 */
function measureCase({ scenario, library }: Case, { heap }: { heap: boolean }): number {
  // A large young generation keeps collections from interrupting the count of allocated bytes.
  // Timing keeps the default, which an application would use.
  const heapArguments = ['--min-semi-space-size=256', '--max-semi-space-size=256']
  const output = execFileSync(
    process.execPath,
    [
      '--expose-gc',
      ...(heap ? heapArguments : []),
      measurePath,
      `--scenario=${scenario}`,
      `--library=${library}`,
      ...(heap ? ['--heap'] : []),
    ],
    { encoding: 'utf8' },
  )
  return Number(output)
}

function shuffled<T>(items: readonly T[]): T[] {
  return items
    .map((item) => ({ item, order: Math.random() }))
    .toSorted((left, right) => left.order - right.order)
    .map(({ item }) => item)
}

function thousands(value: number): string {
  return (value / 1_000).toFixed(3)
}

const revision = execFileSync('git', ['describe', '--always', '--abbrev=40', '--dirty'], {
  encoding: 'utf8',
}).trim()
const { values: options, positionals: requested } = parseArgs({
  args: process.argv.slice(2).filter((argument) => argument !== '--'),
  options: { allocation: { type: 'boolean', default: false } },
  allowPositionals: true,
})
const unknown = requested.filter((name) => !Object.hasOwn(scenarios, name))
if (unknown.length > 0) {
  throw new Error(
    `Unknown scenario ${unknown.join(', ')}. Use ${Object.keys(scenarios).join(', ')}`,
  )
}
const selected = Object.entries(scenarios).filter(
  ([name]) => requested.length === 0 || requested.includes(name),
)
const cases = selected.flatMap(([scenario, { libraries }]) =>
  Object.keys(libraries).map((library) => ({ scenario, library, samples: new Array<number>() })),
)

for (let round = 0; round < ROUNDS; round++) {
  for (const { samples, ...measured } of shuffled(cases)) {
    samples.push(measureCase(measured, { heap: options.allocation }))
  }
}

console.log(`Revision ${revision}\n`)
console.log(
  `Node.js ${process.version}, ${cpus()[0]?.model}, ${process.platform} ${release()} ${process.arch}`,
)
for (const [name, { description, expected, calls, concurrency }] of selected) {
  console.log(`\n### ${name}\n\n${description}\n`)
  console.log(
    `Checked a native promise resolving to \`${expected}\` after ${calls} work call${calls === 1 ? '' : 's'}. Concurrency ${concurrency}.\n`,
  )
  console.log(
    options.allocation
      ? '| Library | KB/op | Range |\n| --- | ---: | ---: |'
      : '| Library | µs/op | Range | KB/op |\n| --- | ---: | ---: | ---: |',
  )
  const rows = cases
    .filter(({ scenario }) => scenario === name)
    .map(({ samples, ...measured }) => {
      const [lowest = NaN, median = NaN, highest = NaN] = samples.toSorted((a, b) => a - b)
      return { ...measured, lowest, median, highest }
    })
    .toSorted((left, right) => left.median - right.median)
  for (const { lowest, median, highest, ...measured } of rows) {
    // Nanoseconds become microseconds, and bytes kilobytes.
    const row = `| ${measured.library} | ${thousands(median)} | ${thousands(lowest)}–${thousands(highest)} |`
    console.log(
      options.allocation ? row : `${row} ${thousands(measureCase(measured, { heap: true }))} |`,
    )
  }
}
