import assert from 'node:assert/strict'
import { realpathSync } from 'node:fs'
import { sep } from 'node:path'
import { fileURLToPath } from 'node:url'

for (const name of [
  '@fixture/alpha',
  '@fixture/beta',
  '@resilience/cancellation',
  '@resilience/schedule',
  '@resilience/schedule/testing',
  '@resilience/time',
  '@resilience/time/testing',
]) {
  const entry = realpathSync(fileURLToPath(import.meta.resolve(name)))
  assert.ok(
    entry.startsWith(import.meta.dirname + sep),
    `${name} resolved outside the consumer: ${entry}`,
  )
}

const alpha = await import('@fixture/alpha')
const beta = await import('@fixture/beta')
const { Deadline, Duration, MonotonicInstant, WallClockInstant, createMonotonicTimeline } =
  await import('@resilience/time')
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
assert.ok(Deadline.never.isUnlimited, 'unlimited deadline public export')
assert.equal(Deadline.never.remaining(), undefined, 'unlimited deadline remaining time')

assert.equal(
  typeof MonotonicInstant.fromTemporal,
  'undefined',
  'monotonic instants have no Temporal conversion',
)
assert.equal(
  typeof createMonotonicTimeline().instant(0n).toTemporal,
  'undefined',
  'monotonic instants have no Temporal conversion',
)

if (typeof Temporal !== 'undefined') {
  const temporalDuration = Temporal.Duration.from({ hours: 1, minutes: 30 })
  const convertedDuration = Duration.fromTemporal(temporalDuration)
  assert.equal(convertedDuration.nanoseconds, 5_400_000_000_000n, 'Temporal Duration conversion')
  assert.ok(
    convertedDuration.toTemporal() instanceof Temporal.Duration,
    'converted Duration returns a native Temporal.Duration',
  )
  assert.throws(
    () => Duration.seconds(2n ** 53n).toTemporal(),
    RangeError,
    'out-of-range Duration rejects instead of truncating',
  )

  const temporalInstant = Temporal.Instant.fromEpochNanoseconds(-123n)
  const convertedInstant = WallClockInstant.fromTemporal(temporalInstant)
  assert.equal(convertedInstant.epochNanoseconds, -123n, 'Temporal Instant conversion')
  assert.equal(
    convertedInstant.toTemporal().epochNanoseconds,
    -123n,
    'converted Instant returns a native Temporal.Instant',
  )
  assert.throws(
    () => WallClockInstant.fromEpochNanoseconds(8_640_000_000_000_000_000_001n).toTemporal(),
    RangeError,
    'out-of-range Instant rejects instead of truncating',
  )
} else {
  assert.throws(
    () => Duration.seconds(1).toTemporal(),
    /Temporal is not available/,
    'Duration conversion checks availability when Temporal is absent',
  )
  assert.throws(
    () => WallClockInstant.fromEpochNanoseconds(0n).toTemporal(),
    /Temporal is not available/,
    'Instant conversion checks availability when Temporal is absent',
  )
}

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

const { createCancellationScope } = await import('@resilience/cancellation')
const { createVirtualClock } = await import('@resilience/time/testing')

/** Counts the any() dependents Node.js records on a signal, which it drops only after GC. */
function dependents(signal) {
  const symbol = Object.getOwnPropertySymbols(signal).find(
    ({ description }) => description === 'kDependantSignals',
  )
  return symbol === undefined ? 0 : (signal[symbol]?.size ?? 0)
}

const control = new AbortController()
const composed = [AbortSignal.any([control.signal]), AbortSignal.any([control.signal])]
assert.equal(dependents(control.signal), composed.length, 'Node.js exposes any() dependents')

const external = new AbortController()
const parent = createCancellationScope()
for (let index = 0; index < 1_000; index += 1) {
  const scope = createCancellationScope({ parent, signal: external.signal })
  if (index % 2 === 0) scope.dispose()
  else scope.cancel()
}
assert.ok(dependents(external.signal) <= 1, 'finished scopes leave an external signal')
assert.equal(dependents(parent.signal), 0, 'finished scopes leave their parent')

const sleepSignal = new AbortController().signal
const virtualClock = createVirtualClock()
for (let index = 0; index < 1_000; index += 1) {
  const pending = virtualClock.sleep(Duration.zero, sleepSignal)
  virtualClock.advanceToNextTimer()
  await pending
}
assert.ok(dependents(sleepSignal) <= 1, 'finished sleeps leave their signal')

const undeclaredEntryPoints = [
  '@fixture/alpha/internal',
  '@fixture/alpha/src/internal.ts',
  '@fixture/alpha/dist/index.js',
  '@fixture/beta/internal',
  '@fixture/beta/src/internal.ts',
  '@fixture/beta/dist/index.js',
  '@resilience/cancellation/scope',
  '@resilience/cancellation/src/scope.ts',
  '@resilience/cancellation/dist/index.js',
  '@resilience/schedule/random',
  '@resilience/schedule/src/random.ts',
  '@resilience/schedule/dist/index.js',
  '@resilience/schedule/dist/testing.js',
  '@resilience/time/duration',
  '@resilience/time/deadline',
  '@resilience/time/instants',
  '@resilience/time/src/duration.ts',
  '@resilience/time/src/deadline.ts',
  '@resilience/time/src/instants.ts',
  '@resilience/time/src/system.ts',
  '@resilience/time/dist/index.js',
  '@resilience/time/dist/instants.js',
  '@resilience/time/dist/system.js',
  '@resilience/time/virtual-clock',
  '@resilience/time/dist/testing.js',
]

for (const specifier of undeclaredEntryPoints) {
  await assert.rejects(import(specifier), { code: 'ERR_PACKAGE_PATH_NOT_EXPORTED' }, specifier)
}

console.log('Packed consumer runtime checks passed.')
