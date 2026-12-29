import { TaskGroup, withTaskGroup, type WaitOptions } from '@resiliencejs/sync'

export interface Mirror {
  upload(release: string, signal: AbortSignal): Promise<void>
}

/** Upload to every mirror, even if some fail. */
export function publish(
  { release, mirrors }: { release: string; mirrors: readonly Mirror[] },
  options?: WaitOptions,
): Promise<void> {
  return withTaskGroup(
    (group) => {
      for (const mirror of mirrors) {
        void group.spawn(({ signal }) => mirror.upload(release, signal))
      }
    },
    { ...options, failureMode: 'collect' },
  )
}

export interface Job {
  run(): Promise<string>
  /** Renews the claim on the job until the signal aborts. */
  renew(signal: AbortSignal): Promise<void>
}

/** Keep the claim on a job while it runs, then stop renewing it. */
export async function runClaimed(job: Job): Promise<string> {
  await using group = new TaskGroup()
  void group.spawn(({ signal }) => job.renew(signal))
  return await job.run()
}
