import { createResource } from '@fixture/alpha/compat'
import { createCancellationScope } from '@resilience/cancellation'
import { execute } from '@resilience/execution'
import { Duration, MonotonicInstant, WallClockInstant, type TimeSource } from '@resilience/time'
import { systemTimeSource } from '@resilience/time/system'
import { createVirtualClock } from '@resilience/time/testing'

export const sources: TimeSource[] = [systemTimeSource, createVirtualClock()]
const duration = Duration.seconds(1).add(Duration.milliseconds(500))
const wall = systemTimeSource.wallNow().add(duration)

export async function consumeWithUsing(signal: AbortSignal): Promise<void> {
  using resource = createResource([], 'resource')
  using scope = createCancellationScope({ signal })
  const child: AbortSignal = scope.signal
  if (!resource.disposed) await systemTimeSource.sleep(duration, child)
}

// The installed declarations accept native disposables and preserve their type.
export const owned: Promise<DisposableStack> = execute((context) =>
  context.use(new DisposableStack()),
)
// @ts-expect-error a resource must implement a disposal protocol
void execute((context) => context.use({ close() {} }))

// @ts-expect-error host declarations do not provide Temporal
Duration.fromTemporal({})
// @ts-expect-error host declarations do not provide Temporal
duration.toTemporal()
// @ts-expect-error host declarations do not provide Temporal
WallClockInstant.fromTemporal({})
// @ts-expect-error host declarations do not provide Temporal
wall.toTemporal()
// @ts-expect-error monotonic instants have no Temporal conversion
MonotonicInstant.fromTemporal({})
// @ts-expect-error monotonic instants have no Temporal conversion
systemTimeSource.monotonicNow().toTemporal()
