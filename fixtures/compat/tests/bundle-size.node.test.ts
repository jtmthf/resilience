import { gzipSync } from 'node:zlib'
import { rolldown } from 'rolldown'
import { expect, it } from 'vitest'

// The most that importing one name may add to an application, in gzipped kB. Raise a limit only
// for code that the name needs. If many grow together, tree shaking has probably stopped working.
const limits: readonly (readonly [kilobytes: number, names: string])[] = [
  [1, 'success rejected failure AttributeKey Attributes StorageKey definePolicy defineTransform'],
  [
    1,
    'operation readOnly idempotent keyedIdempotent nonIdempotent checkRepetition classifyOutcome',
  ],
  [1, 'ResilienceError CancellationError DeadlineExceededError ScopeDisposedError RejectionError'],
  [1, 'ContinuationClosedError RepetitionTimeoutError UnsafeRepetitionError PollingExhaustedError'],
  [1, 'ClosedError BrokenBarrierError LeaseReleasedError Deferred Lease systemRandom'],
  [1, 'QueueFullError WaiterLimitError WaitExpiredError'],
  [1, 'ResultError TimedOutError ExhaustedError UnsafeToRepeatError'],
  [3, 'Duration fullJitter equalJitter proportionalJitter decorrelatedJitter'],
  [4, 'Deadline MonotonicInstant WallClockInstant createMonotonicTimeline'],
  [5.5, 'createSchedule jittered fixed immediate fibonacci linear exponential decorrelated'],
  [5.5, 'aggregateErrors'],
  [6, 'createCancellationScope withCancellationScope'],
  [8, 'AsyncSignal Barrier Condition CountdownLatch Singleflight Permit Semaphore Mutex'],
  [8, 'ReadWriteLock KeyedSemaphore KeyedMutex'],
  [8.5, 'TaskGroup withTaskGroup'],
  [11.5, 'ResourcePool'],
  [18.5, 'Queue'],
  [20.5, 'compose execute executeOutcome start'],
  [21.5, 'timeout deadline when fallback fallbackValue'],
  [22, 'executeResult'],
  [23, 'poll repeat'],
  [24, 'retry'],
]
const limitOf = new Map(
  limits.flatMap(([kilobytes, names]) => names.split(' ').map((name) => [name, kilobytes])),
)

const packages = {
  time: import('@resiliencejs/time'),
  cancellation: import('@resiliencejs/cancellation'),
  schedule: import('@resiliencejs/schedule'),
  execution: import('@resiliencejs/execution'),
  policies: import('@resiliencejs/policies'),
  sync: import('@resiliencejs/sync'),
  admission: import('@resiliencejs/admission'),
  core: import('@resiliencejs/core'),
  neverthrow: import('@resiliencejs/neverthrow'),
}

async function kilobytesOf(name: string, packageName: string): Promise<number> {
  const bundle = await rolldown({
    input: 'entry',
    cwd: import.meta.dirname,
    external: ['neverthrow'],
    plugins: [
      {
        name: 'entry',
        resolveId: (id) => (id === 'entry' ? '\0entry' : undefined),
        load: (id) =>
          id === '\0entry' ? `export { ${name} } from '@resiliencejs/${packageName}'` : undefined,
      },
    ],
  })
  const { output } = await bundle.generate({ minify: true })
  await bundle.close()
  return gzipSync(output[0].code).length / 1024
}

it.each(Object.entries(packages))('keeps each %s import small', async (packageName, exports) => {
  const names = Object.keys(await exports)
  const sizes = await Promise.all(
    names.map(async (name) => ({
      name,
      kilobytes: await kilobytesOf(name, packageName),
      limit: limitOf.get(name),
    })),
  )
  expect(sizes).not.toEqual([])
  expect(sizes.filter(({ kilobytes, limit }) => limit === undefined || kilobytes > limit)).toEqual(
    [],
  )
})
