import assert from 'node:assert/strict'
import { realpathSync } from 'node:fs'
import { sep } from 'node:path'
import { fileURLToPath } from 'node:url'

for (const name of ['@fixture/alpha', '@fixture/beta', '@resilience/time']) {
  const entry = realpathSync(fileURLToPath(import.meta.resolve(name)))
  assert.ok(
    entry.startsWith(import.meta.dirname + sep),
    `${name} resolved outside the consumer: ${entry}`,
  )
}

const alpha = await import('@fixture/alpha')
const beta = await import('@fixture/beta')
const { Duration } = await import('@resilience/time')

assert.equal(alpha.joinTokens([' hello ', 'WORLD']), 'Hello World', 'alpha public entry point')
assert.equal(
  beta.summarizeTokens([' hello ', 'WORLD']),
  '[Hello World]',
  'beta public entry point resolves alpha from the packed installation',
)

assert.equal(
  Duration.hours(1).add(Duration.minutes(30)).nanoseconds,
  5_400_000_000_000n,
  'time public entry point adds exact Durations',
)
assert.equal(Duration.seconds(0.1).nanoseconds, 100_000_000n, 'decimal quantities are exact')
assert.equal(
  Duration.seconds(1).divide(3, { roundingMode: 'halfEven' }).nanoseconds,
  333_333_333n,
  'inexact division rounds as requested',
)
assert.throws(() => Duration.seconds(1).divide(3), RangeError, 'inexact division needs rounding')
assert.throws(() => Duration.seconds(1).add(1000), TypeError, 'raw numbers are not Durations')
assert.throws(() => Duration.seconds(-1), RangeError, 'negative quantities are rejected')
assert.throws(() => +Duration.seconds(1), TypeError, 'implicit numeric coercion is rejected')

const undeclaredEntryPoints = [
  '@fixture/alpha/internal',
  '@fixture/alpha/src/internal.ts',
  '@fixture/alpha/dist/index.js',
  '@fixture/beta/internal',
  '@fixture/beta/src/internal.ts',
  '@fixture/beta/dist/index.js',
  '@resilience/time/duration',
  '@resilience/time/src/duration.ts',
  '@resilience/time/dist/index.js',
]

for (const specifier of undeclaredEntryPoints) {
  await assert.rejects(import(specifier), { code: 'ERR_PACKAGE_PATH_NOT_EXPORTED' }, specifier)
}

console.log('Packed consumer runtime checks passed.')
