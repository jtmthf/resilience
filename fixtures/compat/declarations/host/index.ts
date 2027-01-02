import { DrainController, Gate, Queue } from '@resiliencejs/admission'
import { createCancellationScope } from '@resiliencejs/cancellation'
import { execute } from '@resiliencejs/execution'
import { poll, timeout as limit } from '@resiliencejs/policies/next'
import { AsyncSignal, Condition, ResourcePool, Singleflight } from '@resiliencejs/sync'
import { Duration, MonotonicInstant, WallClockInstant, type TimeSource } from '@resiliencejs/time'
import { systemTimeSource } from '@resiliencejs/time/system'
import { createVirtualClock } from '@resiliencejs/time/testing'

export const sources: TimeSource[] = [systemTimeSource, createVirtualClock()]
const duration = Duration.seconds(1).add(Duration.milliseconds(500))
const wall = systemTimeSource.wallNow().add(duration)

export async function consumeWithUsing(signal: AbortSignal): Promise<void> {
  using scope = createCancellationScope({ signal })
  const child: AbortSignal = scope.signal
  await systemTimeSource.sleep(duration, child)
}

export async function waitWithUsing(signal: AbortSignal): Promise<void> {
  using ready = new AsyncSignal()
  using changed = new Condition()
  await changed.waitUntil(() => true, { signal })
  using scope = createCancellationScope({ signal })
  ready.set()
  await ready.wait({ signal, scope })
}

export async function dequeueWithSignal(signal: AbortSignal): Promise<string> {
  const queue = new Queue<string>()
  await queue.enqueue('a', { signal })
  return (await queue.dequeue({ signal })).value
}

export async function drainWithUsing(signal: AbortSignal): Promise<number> {
  using queue = new Queue<number>()
  queue.tryEnqueue(1)
  queue.close()
  let sum = 0
  for await (const value of queue.items({ signal })) sum += value
  return sum
}

export async function participateWithUsing(work: () => Promise<void>): Promise<boolean> {
  const result = new DrainController().tryRegister()
  if (result.kind !== 'registered') return false
  using registration = result.registration
  await work()
  return !registration.released
}

export async function admitWithUsing(work: () => Promise<void>): Promise<boolean> {
  const result = await new Gate({ concurrency: 1 }).acquire()
  if (result.kind === 'rejected') return false
  using permit = result.permit
  await work()
  return !permit.released
}

export async function closeFlightsWithUsing(): Promise<number> {
  await using flights = new Singleflight<string, number>()
  const closed: boolean = flights.closed
  return closed ? flights.size : flights.pending
}

export async function drainPoolWithUsing(): Promise<number> {
  await using pool = new ResourcePool({ max: 2, create: () => ({ size: 1 }) })
  const size: number = (await pool.acquire()).value.size
  return size + pool.quarantined
}

// The built declarations accept native disposables and preserve their type.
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

export const limited: Promise<Response> = limit('10s').run(({ signal }) =>
  fetch('https://example.com', { signal }),
)

export function pollWithSignal(callerSignal: AbortSignal): Promise<{ done: boolean }> {
  return poll(
    ({ signal }) =>
      limit('1s').run(({ signal: checkSignal }) => ({ done: !checkSignal.aborted }), { signal }),
    {
      every: '1s',
      until: (job) => job.done,
      signal: callerSignal,
    },
  )
}
