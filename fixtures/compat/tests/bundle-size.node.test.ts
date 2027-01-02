import { createRequire } from 'node:module'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'
import { rolldown } from 'rolldown'
import { expect, it } from 'vitest'
import manifest from '../package.json' with { type: 'json' }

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
  [1, 'QueueFullError WaiterLimitError WaitExpiredError Registration ShutdownError'],
  [1, 'ResultError TimedOutError ExhaustedError UnsafeToRepeatError'],
  [1, 'createRecordingObserver createScriptedRandom createSeededRandom ExecutionLimitError'],
  [3, 'Duration fullJitter equalJitter proportionalJitter decorrelatedJitter'],
  [4, 'Deadline MonotonicInstant WallClockInstant createMonotonicTimeline'],
  [4.5, 'systemClock systemSleeper systemTimeSource systemTimer createVirtualClock'],
  [5.5, 'createSchedule jittered fixed immediate fibonacci linear exponential decorrelated'],
  [5.5, 'aggregateErrors'],
  [6, 'createCancellationScope withCancellationScope'],
  [8, 'AsyncSignal Barrier Condition CountdownLatch Singleflight Permit Semaphore Mutex'],
  [8, 'ReadWriteLock KeyedSemaphore KeyedMutex DrainController'],
  [8.5, 'TaskGroup withTaskGroup'],
  [9, 'Shutdown'],
  [9.5, 'Gate'],
  [11.5, 'ResourcePool'],
  [18.5, 'Queue'],
  [20.5, 'compose execute executeOutcome start'],
  [21.5, 'timeout deadline when fallback fallbackValue'],
  [22, 'executeResult'],
  [23, 'poll repeat'],
  [24, 'retry'],
]
// The policies that replace those above, under the same names until the old ones are removed.
const nextEntryPoint = '@resiliencejs/policies/next'
const nextLimits: typeof limits = [
  [0.5, 'TimeoutError StepEndedError RejectedError RepeatPreventedError PollingExhaustedError'],
  [0.5, 'allErrors'],
  [2, 'policy'],
  [2.25, 'fallback'],
  [2.5, 'custom'],
  [3, 'timeout'],
  [3.5, 'poll'],
  // Over its budget of 2.5: reading exact durations takes 0.5, and using late successes, with tries
  // that can overlap or not, takes 0.7. Delays from a schedule, refusals and the shared allowance
  // take the rest.
  [4, 'retry'],
]
const limitsOf = (entryPoint: string) => (entryPoint === nextEntryPoint ? nextLimits : limits)
const namesIn = (rows: typeof limits) => rows.flatMap(([, names]) => names.split(' '))

// Every published entry point except internals, which applications do not import.
const require = createRequire(import.meta.url)
const entryPoints = Object.keys(manifest.dependencies)
  .filter((name) => name.startsWith('@resiliencejs/'))
  .flatMap((name) => {
    const { exports } = require(join('../node_modules', name, 'package.json')) as {
      readonly exports: Readonly<Record<string, unknown>>
    }
    return Object.keys(exports)
      .filter((path) => path !== './internal')
      .map((path) => name + path.slice(1))
  })

async function kilobytesOf({
  name,
  entryPoint,
}: {
  readonly name: string
  readonly entryPoint: string
}): Promise<number> {
  const bundle = await rolldown({
    input: 'entry',
    cwd: import.meta.dirname,
    external: ['neverthrow'],
    plugins: [
      {
        name: 'entry',
        resolveId: (id) => (id === 'entry' ? '\0entry' : undefined),
        load: (id) => (id === '\0entry' ? `export { ${name} } from '${entryPoint}'` : undefined),
      },
    ],
  })
  const { output } = await bundle.generate({ minify: true })
  await bundle.close()
  return gzipSync(output[0].code).length / 1024
}

// Bundling competes with the other hosts for the processor in `pnpm check:compat`.
const timeout = 60_000

it.each(entryPoints)('keeps each import from %s small', { timeout }, async (entryPoint) => {
  const names = Object.keys((await import(entryPoint)) as object)
  const limitOf = new Map(
    limitsOf(entryPoint).flatMap(([kilobytes, row]) =>
      row.split(' ').map((name) => [name, kilobytes]),
    ),
  )
  const sizes = await Promise.all(
    names.map(async (name) => ({
      name,
      kilobytes: await kilobytesOf({ name, entryPoint }),
      limit: limitOf.get(name) ?? 0,
    })),
  )
  expect(sizes).not.toEqual([])
  expect(sizes.filter(({ kilobytes, limit }) => kilobytes > limit)).toEqual([])
})

it('shares most of its code between the pieces of a list', { timeout }, async () => {
  // The budget is 3. Reading exact durations takes 0.5, and late successes take 0.7.
  const name = 'policy, retry, timeout'
  expect(await kilobytesOf({ name, entryPoint: nextEntryPoint })).toBeLessThan(4.25)
})

it('limits each export once and nothing else', async () => {
  for (const rows of [limits, nextLimits]) {
    const modules = await Promise.all(
      entryPoints
        .filter((entryPoint) => limitsOf(entryPoint) === rows)
        .map(async (entryPoint) => (await import(entryPoint)) as object),
    )
    const exported = new Set(modules.flatMap((module) => Object.keys(module)))
    expect(namesIn(rows).toSorted()).toEqual([...exported].toSorted())
  }
})
