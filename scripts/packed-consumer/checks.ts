import { joinTokens } from '@fixture/alpha'
import { summarizeTokens } from '@fixture/beta'
import {
  CancellationError,
  createCancellationScope,
  ScopeDisposedError,
  withCancellationScope,
  type CancellationScope,
  type CancellationScopeOptions,
} from '@resilience/cancellation'
import { systemRandom, type RandomSource } from '@resilience/schedule'
import {
  createScriptedRandom,
  createSeededRandom,
  type ScriptedRandomOptions,
} from '@resilience/schedule/testing'
import {
  createMonotonicTimeline,
  Deadline,
  Duration,
  MonotonicInstant,
  WallClockInstant,
  type Clock,
  type MonotonicTimeline,
  type RoundingMode,
  type RoundingOptions,
} from '@resilience/time'
import {
  createVirtualClock,
  ExecutionLimitError,
  type VirtualClock,
  type VirtualClockOptions,
} from '@resilience/time/testing'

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
const deadline: Deadline = Deadline.after(Duration.seconds(1), {
  monotonicNow: () => monotonic,
}).constrain(Deadline.at(wall.add(Duration.seconds(1)), clock))
const deadlineRemaining: ReturnType<Deadline['remaining']> = deadline.remaining()
const unlimitedDeadline: Deadline = Deadline.never
const unlimitedRemaining: ReturnType<Deadline['remaining']> = unlimitedDeadline.remaining()
const deadlineIsUnlimited: boolean = unlimitedDeadline.isUnlimited

// @ts-expect-error a raw number is not a Duration
Deadline.after(1000, clock)
// @ts-expect-error absolute targets are wall-clock instants
Deadline.at(monotonic, clock)
// @ts-expect-error a plain object is not a Deadline
deadline.constrain({})
// @ts-expect-error deadlines are created through factories
new Deadline()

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

const virtualOptions: VirtualClockOptions = {
  wall,
  monotonic: Duration.seconds(1),
  executionLimit: 100,
}
const virtual: VirtualClock = createVirtualClock(virtualOptions)
const virtualClock: Clock = virtual
const pendingTimers: number = virtual.pendingTimerCount
const advanced: Promise<void> = virtual.advanceByAsync(Duration.seconds(1))
const limitInstant: (error: ExecutionLimitError) => MonotonicInstant = (error) => error.instant
virtual.schedule(Duration.zero, () => {}).cancel()

// @ts-expect-error advancing requires an explicit duration
virtual.advanceBy(1000)
// @ts-expect-error targets are monotonic instants
virtual.advanceTo(wall)
// @ts-expect-error corrections are wall-clock instants
virtual.setWallClock(monotonic)
// @ts-expect-error the pending count is read-only
virtual.pendingTimerCount = 0

const scope: CancellationScope = createCancellationScope()
const scopeOptions: CancellationScopeOptions = { parent: scope }
const scoped: Promise<number> = withCancellationScope(async (child) => {
  child.cancel('reason')
  return 1
}, scopeOptions)
const cancellationCodes: ['ERR_CANCELLED', 'ERR_SCOPE_DISPOSED'] = [
  new CancellationError().code,
  new ScopeDisposedError().code,
]
scope.dispose()

// @ts-expect-error parents are scopes
createCancellationScope({ parent: {} })

const scriptedOptions: ScriptedRandomOptions = { onExhausted: 'repeat' }
const randomSources: readonly RandomSource[] = [
  systemRandom,
  createSeededRandom(1),
  createSeededRandom(1n),
  createScriptedRandom([0, 0.5], scriptedOptions),
  { next: () => 0.5 },
]

// @ts-expect-error random sources are synchronous
const asynchronousRandom: RandomSource = { next: async () => 0.5 }
asynchronousRandom.next()
// @ts-expect-error seeds must be numbers or bigints
createSeededRandom('1')
// @ts-expect-error samples must be numbers
createScriptedRandom(['0.5'])
// @ts-expect-error unsupported exhaustion behavior
createScriptedRandom([0.5], { onExhausted: 'host' })

// @ts-expect-error internal modules are not declared in package exports
type CancellationInternal = typeof import('@resilience/cancellation/scope')
// @ts-expect-error source files are not declared in package exports
type CancellationSource = typeof import('@resilience/cancellation/src/scope.ts')
// @ts-expect-error bundled files are not reachable without an export
type CancellationDist = typeof import('@resilience/cancellation/dist/index.js')
// @ts-expect-error internal modules are not declared in package exports
type ScheduleInternal = typeof import('@resilience/schedule/random')
// @ts-expect-error source files are not declared in package exports
type ScheduleSource = typeof import('@resilience/schedule/src/random.ts')
// @ts-expect-error bundled files are not reachable without an export
type ScheduleDist = typeof import('@resilience/schedule/dist/index.js')
// @ts-expect-error internal modules are not declared in package exports
type TimeInternal = typeof import('@resilience/time/duration')
// @ts-expect-error internal modules are not declared in package exports
type TimeInstants = typeof import('@resilience/time/instants')
// @ts-expect-error source files are not declared in package exports
type TimeSource = typeof import('@resilience/time/src/duration.ts')
// @ts-expect-error internal modules are not declared in package exports
type TimeDeadlineInternal = typeof import('@resilience/time/deadline')
// @ts-expect-error source files are not declared in package exports
type TimeDeadlineSource = typeof import('@resilience/time/src/deadline.ts')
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
  typeof deadline,
  typeof deadlineRemaining,
  typeof unlimitedDeadline,
  typeof unlimitedRemaining,
  typeof deadlineIsUnlimited,
  typeof virtualClock,
  typeof pendingTimers,
  typeof advanced,
  typeof limitInstant,
  typeof randomSources,
  typeof scoped,
  typeof cancellationCodes,
  CancellationInternal,
  CancellationSource,
  CancellationDist,
  ScheduleInternal,
  ScheduleSource,
  ScheduleDist,
  TimeInternal,
  TimeInstants,
  TimeSource,
  TimeDeadlineInternal,
  TimeDeadlineSource,
  TimeDist,
]
