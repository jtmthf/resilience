import { execFileSync } from 'node:child_process'
const composition = process.argv[2] === '--composition'
const names = composition
  ? ['core', 'PA', 'PX', 'EA', 'EX']
  : ['core', 'PA', 'PB', 'PC', 'EA', 'EB', 'EC']
const scenarios = process.argv.slice(composition ? 3 : 2)
for (const scenario of scenarios.length
  ? scenarios
  : ['single', 'pipeline', 'retry', 'contended', 'cancel'].filter(
      (s) => !composition || s !== 'cancel',
    )) {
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
