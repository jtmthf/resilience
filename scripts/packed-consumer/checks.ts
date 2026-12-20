import { joinTokens } from '@fixture/alpha'
import { summarizeTokens } from '@fixture/beta'
import {
  createMonotonicTimeline,
  Duration,
  MonotonicInstant,
  WallClockInstant,
  type Clock,
  type MonotonicTimeline,
  type RoundingMode,
  type RoundingOptions,
} from '@resilience/time'

const joined: string = joinTokens([' hello ', 'WORLD'])
const summarized: string = summarizeTokens([' hello ', 'WORLD'])

const joinSignature: (tokens: readonly string[]) => string = joinTokens
const summarizeSignature: (tokens: readonly string[]) => string = summarizeTokens

// @ts-expect-error joinTokens requires a readonly string array
joinTokens('alpha')
// @ts-expect-error summarizeTokens requires a readonly string array
summarizeTokens(42)

const budget: Duration = Duration.hours(1).add(Duration.minutes(30))
const remaining: Duration = budget.saturatingSubtract(Duration.weeks(1n))
const mode: RoundingMode = 'halfEven'
const rounding: RoundingOptions = { roundingMode: mode }
const third: Duration = Duration.seconds(1).divide(3, rounding)
const order: -1 | 0 | 1 = Duration.compare(third, remaining)
const exact: bigint = budget.multiply(1.5).nanoseconds

// @ts-expect-error a raw number is not a Duration
budget.add(1000)
// @ts-expect-error a raw bigint is not a Duration
budget.subtract(1000n)
// @ts-expect-error a structural look-alike is not a Duration
Duration.compare(budget, { nanoseconds: 0n })
// @ts-expect-error Durations are created through unit factories
new Duration()
// @ts-expect-error unsupported rounding mode
budget.divide(3, { roundingMode: 'halfUp' })

const timeline: MonotonicTimeline = createMonotonicTimeline()
const wall: WallClockInstant = WallClockInstant.fromEpochNanoseconds(0n)
const monotonic: MonotonicInstant = timeline.instant(0n)
const instantElapsed: Duration = monotonic.since(timeline.instant(0n))
const clock: Clock = { wallNow: () => wall, monotonicNow: () => monotonic }

// @ts-expect-error epoch nanoseconds must be a bigint
WallClockInstant.fromEpochNanoseconds(0)
// @ts-expect-error mixed instant types are rejected at compile time
WallClockInstant.compare(wall, monotonic)
// @ts-expect-error mixed instant types cannot be measured
wall.since(monotonic)
// @ts-expect-error a clock must provide both readings
const incompleteClock: Clock = { wallNow: () => wall }
incompleteClock.wallNow()

// @ts-expect-error Temporal declarations are not loaded in this consumer
Duration.fromTemporal({})
// @ts-expect-error Temporal conversions are unavailable without Temporal declarations
budget.toTemporal()
// @ts-expect-error Temporal declarations are not loaded in this consumer
WallClockInstant.fromTemporal({})
// @ts-expect-error Temporal conversions are unavailable without Temporal declarations
wall.toTemporal()
// @ts-expect-error monotonic instants have no Temporal conversion
MonotonicInstant.fromTemporal({})
// @ts-expect-error monotonic instants have no Temporal conversion
monotonic.toTemporal()

// @ts-expect-error internal modules are not declared in package exports
type TimeInternal = typeof import('@resilience/time/duration')
// @ts-expect-error internal modules are not declared in package exports
type TimeInstants = typeof import('@resilience/time/instants')
// @ts-expect-error source files are not declared in package exports
type TimeSource = typeof import('@resilience/time/src/duration.ts')
// @ts-expect-error bundled files are not reachable without an export
type TimeDist = typeof import('@resilience/time/dist/index.js')
// @ts-expect-error internal modules are not declared in package exports
type AlphaInternal = typeof import('@fixture/alpha/internal')
// @ts-expect-error source files are not declared in package exports
type AlphaSource = typeof import('@fixture/alpha/src/internal.ts')
// @ts-expect-error bundled files are not reachable without an export
type AlphaDist = typeof import('@fixture/alpha/dist/index.js')
// @ts-expect-error internal modules are not declared in package exports
type BetaInternal = typeof import('@fixture/beta/internal')
// @ts-expect-error source files are not declared in package exports
type BetaSource = typeof import('@fixture/beta/src/internal.ts')
// @ts-expect-error bundled files are not reachable without an export
type BetaDist = typeof import('@fixture/beta/dist/index.js')

export type ConsumerChecks = [
  typeof joined,
  typeof summarized,
  typeof joinSignature,
  typeof summarizeSignature,
  AlphaInternal,
  AlphaSource,
  AlphaDist,
  BetaInternal,
  BetaSource,
  BetaDist,
  typeof order,
  typeof exact,
  typeof instantElapsed,
  typeof clock,
  TimeInternal,
  TimeInstants,
  TimeSource,
  TimeDist,
]
