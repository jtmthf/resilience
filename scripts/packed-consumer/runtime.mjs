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
const { Duration, MonotonicInstant, createMonotonicTimeline } = await import('@resilience/time')
const { systemClock } = await import('@resilience/time/system')

assert.equal(alpha.joinTokens([' hello ', 'WORLD']), 'Hello World', 'alpha public entry point')
assert.equal(
  beta.summarizeTokens([' hello ', 'WORLD']),
  '[Hello World]',
  'beta public entry point resolves alpha from the packed installation',
)

assert.equal(
  Duration.hours(1).add(Duration.minutes(30)).nanoseconds,
  5_400_000_000_000n,
  'time public entry point',
)

const monotonicBefore = systemClock.monotonicNow()
const monotonicAfter = systemClock.monotonicNow()
assert.ok(monotonicBefore.nanoseconds >= 0n, 'system clock monotonic reading')
assert.ok(
  monotonicAfter.since(monotonicBefore).nanoseconds >= 0n,
  'system clock monotonic readings share one timeline',
)
assert.equal(typeof systemClock.wallNow().epochNanoseconds, 'bigint', 'system clock wall reading')
assert.throws(
  () => MonotonicInstant.compare(monotonicBefore, createMonotonicTimeline().instant(0n)),
  RangeError,
  'system and independent monotonic timelines are rejected',
)

const undeclaredEntryPoints = [
  '@fixture/alpha/internal',
  '@fixture/alpha/src/internal.ts',
  '@fixture/alpha/dist/index.js',
  '@fixture/beta/internal',
  '@fixture/beta/src/internal.ts',
  '@fixture/beta/dist/index.js',
  '@resilience/time/duration',
  '@resilience/time/instants',
  '@resilience/time/src/duration.ts',
  '@resilience/time/src/instants.ts',
  '@resilience/time/src/system.ts',
  '@resilience/time/dist/index.js',
  '@resilience/time/dist/instants.js',
  '@resilience/time/dist/system.js',
]

for (const specifier of undeclaredEntryPoints) {
  await assert.rejects(import(specifier), { code: 'ERR_PACKAGE_PATH_NOT_EXPORTED' }, specifier)
}

console.log('Packed consumer runtime checks passed.')
