import {
  createCompatDuration,
  createCompatInstant,
  fromTemporalDuration,
  fromTemporalInstant,
  type CompatDuration,
  type CompatInstant,
} from '@fixture/alpha/compat'

const temporalDuration = Temporal.Duration.from({ hours: 1 })
const duration: CompatDuration = fromTemporalDuration(temporalDuration)
const roundTripDuration: Temporal.Duration = duration.toTemporal()
const durationSum: CompatDuration = duration.add(createCompatDuration(1n))
const temporalInstant = Temporal.Instant.fromEpochMilliseconds(0)
const instant: CompatInstant = fromTemporalInstant(temporalInstant)
const roundTripInstant: Temporal.Instant = instant.toTemporal()
const instantValue: CompatInstant = createCompatInstant(0n)

export type CapabilityDeclarations = [
  Disposable,
  DisposableStack,
  typeof Symbol.dispose,
  typeof roundTripDuration,
  typeof durationSum,
  typeof roundTripInstant,
  typeof instantValue,
]
