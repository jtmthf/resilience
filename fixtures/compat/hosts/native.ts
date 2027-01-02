import { execFileSync } from 'node:child_process'
import { globSync } from 'node:fs'
import { join } from 'node:path'

const cwd = join(import.meta.dirname, '../../..')
const files = globSync('{packages/*,fixtures/compat}/tests/*.portable.test.ts', { cwd }).map(
  (file) => './' + file,
)
if (files.length === 0) throw new Error('No portable tests found')
execFileSync('bun', ['test', '--only-failures', '--timeout=30000', ...files], {
  cwd,
  stdio: 'inherit',
})
// Jest expect detects CI through environment variables. Give it only PATH.
execFileSync(
  'deno',
  [
    'test',
    '--parallel',
    '--allow-env',
    '--no-check',
    '--unstable-sloppy-imports',
    '--node-modules-dir=manual',
    ...files,
  ],
  { cwd, stdio: 'inherit', env: { PATH: process.env['PATH'] } },
)
