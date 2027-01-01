import { readFileSync } from 'node:fs'
import { strict as assert } from 'node:assert'
type Sample = [string, string, number, number]
const rows: Sample[] = readFileSync(process.argv[2] ?? 'samples.jsonl', 'utf8')
  .trim()
  .split('\n')
  .map((line) => JSON.parse(line))
const composition = rows.some((row) => row[0] === 'PX')
const candidate = composition ? 'X' : 'B'
const scenarios = new Set(rows.map((row) => row[1]))
function stats(values: number[]) {
  assert.equal(values.length, 3)
  const [low = 0, median = 0, high = 0] = values.toSorted((a, b) => a - b)
  return { low, median, high }
}
function range(values: number[], digits: number) {
  const { low, median, high } = stats(values)
  return median.toFixed(digits) + ' (' + low.toFixed(digits) + '–' + high.toFixed(digits) + ')'
}
function change(values: number[], base: number[]) {
  const { median } = stats(values.map((v, i) => v / (base[i] ?? NaN)))
  return ((median - 1) * 100).toFixed(1) + '%'
}
console.log(composition ? '# Composition measurements\n' : '# Prototype measurements\n')
if (composition)
  console.log(
    'X runs the extensible policy interpreter with safety checks. A runs the fixed policy order. Core is the existing Promise SDK.\n',
  )
console.log(
  `P runs a Promise, E runs Effect. Time and estimated bytes per operation show median (minimum–maximum). The last two columns compare ${candidate} to A within each adapter using the median of paired ratios. Contended time is elapsed batch time divided by 16.\n`,
)
console.log(
  `| Workload | Path | µs/op | Bytes/op | ${candidate} vs A time | ${candidate} vs A bytes |`,
)
console.log('| --- | --- | ---: | ---: | ---: | ---: |')
for (const scenario of scenarios) {
  for (const name of new Set(rows.map((row) => row[0]))) {
    const sample = (id: string) => rows.filter((row) => row[0] === id && row[1] === scenario)
    const data = sample(name)
    const base = sample(name.replace(candidate, 'A'))
    const compare = (index: 2 | 3) =>
      name.endsWith(candidate)
        ? change(
            data.map((row) => row[index]),
            base.map((row) => row[index]),
          )
        : ''
    console.log(
      '| ' +
        [
          scenario,
          name,
          range(
            data.map((row) => row[2]),
            2,
          ),
          range(
            data.map((row) => row[3]),
            0,
          ),
          compare(2),
          compare(3),
        ].join(' | ') +
        ' |',
    )
  }
}
