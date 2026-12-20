import { spawnSync } from 'node:child_process'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const args = process.argv.slice(2).filter((arg) => arg !== '--')
let seed
let replayPath

for (let index = 0; index < args.length; index += 1) {
  const arg = args[index]
  if (arg === '--seed') {
    seed = args[index + 1]
    index += 1
  } else if (arg?.startsWith('--seed=')) {
    seed = arg.slice('--seed='.length)
  } else if (arg === '--path') {
    replayPath = args[index + 1]
    index += 1
  } else if (arg?.startsWith('--path=')) {
    replayPath = arg.slice('--path='.length)
  } else {
    console.error(`Unknown argument: ${arg}`)
    process.exit(1)
  }
}

if (!seed || !/^-?\d+$/.test(seed) || !replayPath) {
  console.error('Usage: pnpm replay:property --seed <number> --path "<path>"')
  process.exit(1)
}

const result = spawnSync(
  'pnpm',
  [
    '--filter',
    '@fixture/alpha',
    'exec',
    'vitest',
    'run',
    'tests/join-tokens.property.test.ts',
    '--reporter=verbose',
  ],
  {
    cwd: root,
    encoding: 'utf8',
    env: {
      ...process.env,
      FAST_CHECK_REPLAY_SEED: seed,
      FAST_CHECK_REPLAY_PATH: replayPath,
    },
  },
)

if (result.error) {
  throw result.error
}

process.stdout.write(result.stdout ?? '')
process.stderr.write(result.stderr ?? '')
process.exit(result.status ?? 1)
