import { execFileSync } from 'node:child_process'
import { join } from 'node:path'
import { expect, it } from 'vitest'

it('leaves an unobserved rejection for the host to report', () => {
  const script = `
    import { Deferred } from '@resiliencejs/sync'

    const reason = new Error('unreported')
    const deferred = new Deferred()
    const reported = new Promise((resolve) => {
      process.once('unhandledRejection', (caught, promise) => {
        resolve(caught === reason && promise === deferred.promise)
      })
    })
    if (!deferred.reject(reason) || deferred.resolved !== true) process.exit(1)
    if (!(await reported)) process.exit(1)
    process.stdout.write('reported')
  `
  const output = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: join(import.meta.dirname, '..'),
    encoding: 'utf8',
  })
  expect(output).toBe('reported')
})
