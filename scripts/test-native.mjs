import { execFileSync } from 'node:child_process'
import { globSync } from 'node:fs'

const files = globSync('packages/*/tests/*.portable.test.ts').map((file) => './' + file)
if (!files.length) throw new Error('No portable tests found')
execFileSync('bun', ['test', ...files], { stdio: 'inherit' })
// Jest expect detects CI through environment variables. Give it only PATH.
execFileSync(
  'deno',
  [
    'test',
    '--allow-env',
    '--no-check',
    '--unstable-sloppy-imports',
    '--node-modules-dir=manual',
    ...files,
  ],
  {
    stdio: 'inherit',
    env: { PATH: process.env.PATH },
  },
)
