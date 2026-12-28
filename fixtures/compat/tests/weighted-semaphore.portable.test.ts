import { expect, it } from '@fixture/test-runner'
import { JobRunner, type Job } from './weighted-semaphore-example.ts'

function job(name: string, connections: number) {
  const finished = Promise.withResolvers<string>()
  const state = { started: false }
  const definition: Job<string> = {
    connections,
    run: () => {
      state.started = true
      return finished.promise
    },
  }
  return { definition, state, finish: () => finished.resolve(name) }
}

it('pauses new jobs, keeps running ones and admits waiting jobs in order on resume', async () => {
  const runner = new JobRunner(4)
  const [running, large, small] = [job('running', 2), job('large', 4), job('small', 1)]
  const results = [running, large, small].map(({ definition }) => runner.run(definition))
  expect(running.state.started).toBe(true)
  // The small job would fit, but it arrived after the large one.
  expect(runner.waiting).toBe(2)

  runner.limit(0)
  running.finish()
  expect(await results[0]).toBe('running')
  expect(runner.waiting).toBe(2)

  runner.limit(4)
  large.finish()
  expect(await results[1]).toBe('large')
  small.finish()
  expect(await results[2]).toBe('small')
  expect(runner.waiting).toBe(0)
})

it('lets later jobs through when a large job is interrupted', async () => {
  const runner = new JobRunner(4)
  const [running, large, small] = [job('running', 2), job('large', 4), job('small', 1)]
  const first = runner.run(running.definition)
  const controller = new AbortController()
  const interrupted = runner
    .run(large.definition, { signal: controller.signal })
    .catch((reason: unknown) => reason)
  const last = runner.run(small.definition)
  controller.abort('stopped')
  expect(await interrupted).toBe('stopped')
  small.finish()
  expect(await last).toBe('small')
  expect(large.state.started).toBe(false)
  running.finish()
  expect(await first).toBe('running')
})

it('rejects a job that needs more connections than the limit can ever allow', async () => {
  const runner = new JobRunner(2)
  const { definition, state } = job('impossible', 3)
  await expect(runner.run(definition)).rejects.toBeInstanceOf(RangeError)
  expect(state.started).toBe(false)
})
