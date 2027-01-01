import { execFileSync } from 'node:child_process'
const names = ['core', 'PA', 'PB', 'PC', 'EA', 'EB', 'EC']
const scenarios = process.argv.slice(2)
for (const scenario of scenarios.length
  ? scenarios
  : ['single', 'pipeline', 'retry', 'contended', 'cancel']) {
  for (let round = 0; round < 3; round++) {
    for (const name of round === 1 ? names.toReversed() : names) {
      const line = execFileSync(
        process.execPath,
        ['--min-semi-space-size=256', '--max-semi-space-size=256', 'measure.ts', name, scenario],
        { encoding: 'utf8' },
      )
      process.stdout.write(line)
    }
  }
}
