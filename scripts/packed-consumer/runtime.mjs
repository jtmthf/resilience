import assert from 'node:assert/strict'
import { cpSync, readFileSync, realpathSync } from 'node:fs'
import { join, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import consumer from './package.json' with { type: 'json' }

for (const name of Object.keys(consumer.dependencies)) {
  const file = join(import.meta.dirname, 'node_modules', name, 'package.json')
  const manifest = JSON.parse(readFileSync(file, 'utf8'))
  for (const subpath of Object.keys(manifest.exports)) {
    const specifier = name + subpath.slice(1)
    const entry = realpathSync(fileURLToPath(import.meta.resolve(specifier)))
    assert.ok(
      entry.startsWith(import.meta.dirname + sep),
      specifier + ' resolved outside the consumer',
    )
    await import(specifier)
  }
  for (const path of ['/internal', '/src/index.ts', '/dist/index.js']) {
    await assert.rejects(
      import(name + path),
      { code: 'ERR_PACKAGE_PATH_NOT_EXPORTED' },
      name + path,
    )
  }
}

// Install second copies, as a dependency tree with conflicting versions would. Guards and the kernel must
// recognize their errors, but an error cannot turn a caller's abort into a timeout.
const copy = join(import.meta.dirname, 'copy')
for (const name of ['@resilience/time', '@resilience/cancellation', '@resilience/execution']) {
  cpSync(
    realpathSync(join(import.meta.dirname, 'node_modules', name)),
    join(copy, 'node_modules', name),
    { recursive: true },
  )
}
const local = await import('./error-copy.mjs')
cpSync(join(import.meta.dirname, 'error-copy.mjs'), join(copy, 'error-copy.mjs'))
const other = await import('./copy/error-copy.mjs')
for (const [from, to] of [
  [local, other],
  [other, local],
]) {
  assert.notEqual(from.ResilienceError, to.ResilienceError)
  assert.notEqual(from.RejectionError, to.RejectionError)
  const refusal = new from.UnsafeRepetitionError('unsafe-overlap')
  const outcome = await to
    .compose(
      to.definePolicy({ name: 'refusing', wrap: () => Promise.resolve(from.rejected(refusal)) }),
    )
    .executeOutcome(() => 'unreachable')
  assert.equal(outcome.kind, 'rejected')
  assert.equal(outcome.error, refusal)
  assert.ok(!(refusal instanceof to.ResilienceError))
  assert.ok(to.UnsafeRepetitionError.is(refusal))
  assert.ok(to.RejectionError.is(refusal))
  assert.ok(to.ResilienceError.is(refusal))
  assert.ok(!to.ContinuationClosedError.is(refusal))

  const deadlineError = new from.DeadlineExceededError()
  const aborted = await to.executeOutcome(() => 'unreachable', {
    signal: AbortSignal.abort(deadlineError),
  })
  assert.equal(aborted.kind, 'cancelled')
  assert.equal(aborted.error, deadlineError)
  assert.ok(to.DeadlineExceededError.is(deadlineError))
}
