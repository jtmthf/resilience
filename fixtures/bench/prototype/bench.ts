import { execFileSync } from 'node:child_process'
const composition = process.argv[2] === '--composition'
const native = process.argv[2] === '--native'
const original = composition
  ? ['core', 'PA', 'PX', 'EA', 'EX']
  : ['core', 'PA', 'PB', 'PC', 'EA', 'EB', 'EC']
const names = native ? ['EU', 'EN', 'EX'] : original
const scenarios = process.argv.slice(composition || native ? 3 : 2)
for (const scenario of scenarios.length
  ? scenarios
  : ['single', 'pipeline', 'retry', 'contended', 'cancel'].filter(
      (s) => !(composition || native) || s !== 'cancel',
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
