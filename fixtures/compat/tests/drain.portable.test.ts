import { expect, it } from '@fixture/test-runner'
import { JobRunner } from './drain-example.ts'

/** A job that runs until told to finish. */
function startJob(runner: JobRunner) {
  const { promise, resolve } = Promise.withResolvers<void>()
  return { finish: resolve, ran: runner.run(() => promise) }
}
const ignored = () => Promise.resolve()

it('pauses once the running jobs have finished, and runs others after resuming', async () => {
  const runner = new JobRunner()
  const [first, second] = [startJob(runner), startJob(runner)]
  const paused = runner.pause()
  expect(await runner.run(ignored)).toBe(false)
  first.finish()
  expect(await first.ran).toBe(true)
  expect(runner.running).toBe(1)
  second.finish()
  expect(await paused).toBe(true)
  expect(runner.resume()).toBe(true)
  expect(await runner.run(ignored)).toBe(true)
})

it('tells whoever paused that somebody resumed first, and still counts the job at the next pause', async () => {
  const runner = new JobRunner()
  const job = startJob(runner)
  const cancelled = runner.pause()
  runner.resume()
  const paused = runner.pause()
  expect(await cancelled).toBe(false)
  job.finish()
  expect(await paused).toBe(true)
})

it('lets one caller give up on a pause while the jobs and other callers go on', async () => {
  const runner = new JobRunner()
  const job = startJob(runner)
  const controller = new AbortController()
  const abandoned = runner.pause({ signal: controller.signal })
  const paused = runner.pause()
  controller.abort('took too long')
  await expect(abandoned).rejects.toBe('took too long')
  expect(runner.running).toBe(1)
  job.finish()
  expect(await paused).toBe(true)
})

it('stops for good after the running jobs, even one that fails', async () => {
  const runner = new JobRunner()
  const failed = expect(runner.run(() => Promise.reject(new Error('failed')))).rejects.toThrow(
    'failed',
  )
  await runner.stop()
  await failed
  expect(runner.running).toBe(0)
  expect(runner.resume()).toBe(false)
  expect(await runner.run(ignored)).toBe(false)
})
