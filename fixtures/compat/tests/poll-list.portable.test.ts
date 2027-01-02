import { expect, it } from '@fixture/test-runner'
import { waitForJob } from '../../../apps/docs/examples/wait-for-job.ts'

it('returns the finished job after retrying a failed check', async () => {
  let calls = 0
  const done = { status: 'done' } as const
  const result = await waitForJob(
    async (id, signal) => {
      expect(id).toBe('job-42')
      expect(signal.aborted).toBe(false)
      if (++calls === 1) throw new Error('temporarily unavailable')
      return done
    },
    { id: 'job-42' },
  )
  expect(result).toBe(done)
  expect(calls).toBe(2)
})
