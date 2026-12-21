import {
  createCompatDuration,
  createCompatInstant,
  createResource,
  fromTemporalDuration,
  fromTemporalInstant,
  monotonicNow,
  probeSignalComposition,
  probeTemporal,
  runtimeCapabilities,
  schedule,
  sleep,
  type CompatDuration,
  type CompatInstant,
  type DisposableScope,
  type RuntimeCapabilities,
  type SignalCompositionProbe,
  type SleepOutcome,
  type TemporalProbe,
} from '@fixture/alpha/compat'
import {
  createCancellationScope,
  withCancellationScope,
  type CancellationScope,
} from '@resilience/cancellation'
import {
  Duration,
  MonotonicInstant,
  WallClockInstant,
  type Clock,
  type Timer,
  type TimerHandle,
  type Sleeper,
  type TimeSource,
} from '@resilience/time'
import { systemClock, systemTimer, systemSleeper, systemTimeSource } from '@resilience/time/system'
import { createVirtualClock } from '@resilience/time/testing'

const source: TimeSource = systemTimeSource
const timer: Timer = systemTimer
const sleeper: Sleeper = systemSleeper
const handle: TimerHandle = timer.schedule(Duration.seconds(1), () => {})
handle.cancel()
const wait: Promise<void> = sleeper.sleep(Duration.seconds(1), new AbortController().signal)
// @ts-expect-error timers require explicit durations
source.schedule(1, () => {})
// @ts-expect-error sleep requires explicit durations
source.sleep(0)
// @ts-expect-error cancellation takes a native AbortSignal
source.sleep(Duration.seconds(1), 'signal')

const virtualSource: TimeSource = createVirtualClock()
void virtualSource.sleep(Duration.seconds(1), new AbortController().signal)

const scope: CancellationScope = createCancellationScope({ signal: new AbortController().signal })
const scopeSignal: AbortSignal = scope.signal
const disposableScope: Disposable = scope
const scopedWait: Promise<void> = withCancellationScope(
  (child) => sleeper.sleep(Duration.seconds(1), child.signal),
  { parent: scope },
)
// @ts-expect-error external cancellation takes a native AbortSignal
createCancellationScope({ signal: 'signal' })

const system: Clock = systemClock
const systemWall: WallClockInstant = system.wallNow()
const systemMonotonic: MonotonicInstant = system.monotonicNow()
const systemElapsed = systemMonotonic.since(system.monotonicNow())

const resource: DisposableScope = createResource([], 'resource')
const disposed: boolean = resource.disposed
resource.dispose()
const outcome: Promise<SleepOutcome> = sleep(0)
const cancel: () => void = schedule(0, () => {})
const now: number = monotonicNow()
const signals: SignalCompositionProbe = probeSignalComposition()
const temporal: TemporalProbe = probeTemporal()
const capabilities: RuntimeCapabilities = runtimeCapabilities()
const controller = new AbortController()
const cancelled: Promise<SleepOutcome> = sleep(1, controller.signal)
const duration: CompatDuration = createCompatDuration(5n).add(createCompatDuration(5n))
const durationNanoseconds: bigint = duration.nanoseconds
const instant: CompatInstant = createCompatInstant(0n)
const instantEpochNanoseconds: bigint = instant.epochNanoseconds
const timeDuration: Duration = Duration.seconds(1).add(Duration.milliseconds(500))
const timeDurationNanoseconds: bigint = timeDuration.nanoseconds
const timeInstant: WallClockInstant =
  WallClockInstant.fromEpochNanoseconds(1_000_000_000n).add(timeDuration)
const timeInstantEpochNanoseconds: bigint = timeInstant.epochNanoseconds

// @ts-expect-error Duration conversions are unavailable without Temporal declarations
Duration.fromTemporal({})
// @ts-expect-error Duration conversions are unavailable without Temporal declarations
timeDuration.toTemporal()
// @ts-expect-error Instant conversions are unavailable without Temporal declarations
WallClockInstant.fromTemporal({})
// @ts-expect-error Instant conversions are unavailable without Temporal declarations
timeInstant.toTemporal()
// @ts-expect-error monotonic instants have no Temporal conversion
MonotonicInstant.fromTemporal({})
// @ts-expect-error monotonic instants have no Temporal conversion
systemMonotonic.toTemporal()

// @ts-expect-error Temporal declarations are not loaded in this consumer
type DurationToTemporal = typeof duration.toTemporal
// @ts-expect-error Temporal conversion is unavailable without Temporal declarations
fromTemporalDuration({})
// @ts-expect-error Temporal conversion is unavailable without Temporal declarations
fromTemporalInstant({})
// @ts-expect-error delay must be a number
schedule('soon', () => {})
// @ts-expect-error signal must be an AbortSignal
sleep(0, 'signal')
// @ts-expect-error resource names are strings
createResource([], 1)
// @ts-expect-error epoch nanoseconds must be a bigint
systemWall.epochNanoseconds = 0
// @ts-expect-error monotonic instants are immutable
systemMonotonic.nanoseconds = 0n
// @ts-expect-error internal modules are not declared in package exports
type AlphaCompatInternal = typeof import('@fixture/alpha/compat/internal')
// @ts-expect-error source files are not declared in package exports
type AlphaCompatSource = typeof import('@fixture/alpha/src/compat.ts')

export function consumeWithUsing(): string[] {
  const events: string[] = []
  using scoped = createResource(events, 'using')
  using child = createCancellationScope({ parent: scope })
  events.push(scoped && !child.signal.aborted ? 'ready' : 'missing')
  return events
}

export type HostConsumerChecks = [
  typeof resource,
  typeof disposed,
  typeof outcome,
  typeof cancel,
  typeof now,
  typeof signals,
  typeof temporal,
  typeof capabilities,
  typeof cancelled,
  typeof duration,
  typeof durationNanoseconds,
  typeof instant,
  typeof instantEpochNanoseconds,
  typeof timeDuration,
  typeof timeDurationNanoseconds,
  typeof timeInstant,
  typeof timeInstantEpochNanoseconds,
  typeof wait,
  typeof scopeSignal,
  typeof disposableScope,
  typeof scopedWait,
  typeof system,
  typeof systemWall,
  typeof systemMonotonic,
  typeof systemElapsed,
  DurationToTemporal,
  AlphaCompatInternal,
  AlphaCompatSource,
  ReturnType<typeof consumeWithUsing>,
]
