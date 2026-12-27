// The repeat examples in packages/policies/README.md.
import { idempotent, readOnly, repeat, type ExecutionOptions } from '@resiliencejs/core'

// Each call deletes one batch and reports how many rows it removed.
const untilEmpty = repeat({ until: (deleted) => deleted === 0, interval: '100ms' })

export function purgeExpired(
  deleteBatch: (signal: AbortSignal) => Promise<number>,
  { runtime }: Pick<ExecutionOptions, 'runtime'> = {},
): Promise<number> {
  return untilEmpty.execute(({ signal }) => deleteBatch(signal), {
    semantics: idempotent(),
    runtime,
  })
}

export function reportHealth(
  check: (signal: AbortSignal) => Promise<void>,
  shutdown: AbortSignal,
): Promise<void> {
  return repeat({ times: Infinity, interval: '30s' }).execute(({ signal }) => check(signal), {
    semantics: readOnly(),
    signal: shutdown,
  })
}

const semantics = readOnly()
const sampling = repeat({ times: 5, interval: '1s', collect: true })
const following = repeat({
  until: (line) => line === 'done',
  interval: '1s',
  collect: { limit: 3 },
})

/** Measures the latency five times, a second apart. */
export function sampleLatency(
  measure: (signal: AbortSignal) => Promise<number>,
  { runtime }: Pick<ExecutionOptions, 'runtime'> = {},
): Promise<number[]> {
  return sampling.execute(({ signal }) => measure(signal), { semantics, runtime })
}

/** Follows a job for as long as it takes, then returns its last three lines. */
export function lastLines(
  readLine: (signal: AbortSignal) => Promise<string>,
  { runtime }: Pick<ExecutionOptions, 'runtime'> = {},
): Promise<string[]> {
  return following.execute(({ signal }) => readLine(signal), { semantics, runtime })
}

const counting = repeat({
  until: (deleted) => deleted === 0,
  reduce: {
    initial: () => 0,
    step: (total, deleted: number) => total + deleted,
  },
})

export function countDeleted(
  deleteBatch: (signal: AbortSignal) => Promise<number>,
): Promise<number> {
  return counting.execute(({ signal }) => deleteBatch(signal), { semantics: idempotent() })
}
