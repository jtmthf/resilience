import {
  createMonotonicTimeline,
  Duration,
  MonotonicInstant,
  WallClockInstant,
} from '@resiliencejs/time'

const temporalDuration = Temporal.Duration.from({ hours: 1 })
const temporalInstant = Temporal.Instant.fromEpochMilliseconds(0)
const timeDuration: Duration = Duration.fromTemporal(temporalDuration)
const timeRoundTripDuration: Temporal.Duration = timeDuration.toTemporal()
const timeDurationSum: Duration = timeDuration.add(Duration.minutes(30))
const timeInstant: WallClockInstant = WallClockInstant.fromTemporal(temporalInstant)
const timeRoundTripInstant: Temporal.Instant = timeInstant.toTemporal()
const timeInstantValue: WallClockInstant = WallClockInstant.fromEpochNanoseconds(0n)

// @ts-expect-error monotonic instants have no Temporal conversion
MonotonicInstant.fromTemporal(temporalInstant)
// @ts-expect-error monotonic instants have no Temporal conversion
createMonotonicTimeline().instant(0n).toTemporal()

export type CapabilityDeclarations = [
  Disposable,
  DisposableStack,
  typeof Symbol.dispose,
  PromiseWithResolvers<void>,
  typeof Promise.withResolvers,
  typeof timeRoundTripDuration,
  typeof timeDurationSum,
  typeof timeRoundTripInstant,
  typeof timeInstantValue,
]
