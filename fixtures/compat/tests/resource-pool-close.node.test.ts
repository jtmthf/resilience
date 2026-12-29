import { execFileSync } from 'node:child_process'
import { join } from 'node:path'
import { expect, it } from 'vitest'

it.each([
  ['pool.close()', 1],
  ['pool.close().catch(() => {})', 0],
  ['pool.close({ signal: live })', 1],
  ['pool.close({ signal: live }).catch(() => {})', 0],
  ['pool.close({ signal: AbortSignal.abort() }).catch(() => {})', 0],
])('leaves the host to report a shutdown failure only if nobody handles %s', (close, count) => {
  const script = `
    import { ResourcePool } from '@resiliencejs/sync'

    let unhandled = 0
    process.on('unhandledRejection', () => unhandled++)
    const live = new AbortController().signal
    const pool = new ResourcePool({
      max: 1,
      create: () => 1,
      destroy: () => Promise.reject(new Error('shutdown failed')),
    })
    await pool.warmup(1)
    void ${close}
    await new Promise((resolve) => setTimeout(resolve, 5))
    if (pool.size !== 0) process.exit(1)
    process.stdout.write(String(unhandled))
  `
  const output = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: join(import.meta.dirname, '..'),
    encoding: 'utf8',
  })
  expect(output).toBe(String(count))
})
