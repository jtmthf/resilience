// The poll example in packages/policies/README.md.
import {
  compose,
  deadline,
  poll,
  PollingExhaustedError,
  readOnly,
  RepetitionTimeoutError,
  retry,
  timeout,
  type ExecutionOptions,
} from '@resiliencejs/core'

type Status = 'queued' | 'running' | 'done'

// Two minutes in total. Each observation gets its own three calls of up to five seconds.
const untilDone = compose(
  deadline('2m'),
  poll({ until: (status) => status === 'done', interval: '2s' }),
  retry(),
  timeout('5s'),
)

export async function waitForJob(
  readStatus: (signal: AbortSignal) => Promise<Status>,
  { runtime, signal }: Pick<ExecutionOptions, 'runtime' | 'signal'> = {},
): Promise<string> {
  try {
    return await untilDone.execute((attempt) => readStatus(attempt.signal), {
      semantics: readOnly(),
      runtime,
      signal,
    })
  } catch (error) {
    if (PollingExhaustedError.is(error))
      return `still ${String(error.lastValue)} after ${error.observations} checks`
    if (RepetitionTimeoutError.is(error) && error.lastOutcome.kind === 'success')
      return `still ${String(error.lastOutcome.value)} when time ran out`
    throw error
  }
}
