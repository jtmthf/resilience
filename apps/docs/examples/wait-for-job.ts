import { poll, retry, timeout } from '@resiliencejs/policies/next'

interface Job {
  readonly status: 'running' | 'done'
}

export function waitForJob(
  checkJob: (id: string, signal: AbortSignal) => Promise<Job>,
  { id, signal: callerSignal }: { id: string; signal?: AbortSignal },
): Promise<Job> {
  const check = retry({ retries: 1, delay: '100ms' })
  return timeout('5s').run(
    ({ signal: pollSignal }) =>
      poll(
        ({ signal }) =>
          check.run(({ signal: checkSignal }) => checkJob(id, checkSignal), { signal }),
        {
          every: '1s',
          until: (job) => job.status === 'done',
          signal: pollSignal,
        },
      ),
    { signal: callerSignal },
  )
}
