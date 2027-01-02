import { expect, it } from '@fixture/test-runner'
import { Duration } from '@resiliencejs/time'
import { createVirtualClock } from '@resiliencejs/time/testing'
import { BackgroundJobs, shutdownOf, type Service } from './shutdown-example.ts'

/** A service that logs what closes, and the shutdown that closes it. */
function startService({ cacheFails = false } = {}) {
  const log: string[] = []
  const close = (name: string) => () => {
    log.push(name)
    return Promise.resolve()
  }
  const jobs = new BackgroundJobs()
  const service: Service = {
    server: { close: close('server'), disconnectAll: () => log.push('disconnected') },
    jobs,
    database: { close: close('database') },
    cache: { close: cacheFails ? () => Promise.reject(new Error('cache lost')) : close('cache') },
  }
  const clock = createVirtualClock()
  return { log, jobs, clock, shutdown: shutdownOf(service, { time: clock }) }
}

it('lets jobs finish before it closes what they use', async () => {
  const { log, jobs, shutdown } = startService()
  const job = Promise.withResolvers<void>()
  jobs.start(() => job.promise.then(() => void log.push('job')))
  const report = shutdown.run()
  job.resolve()
  expect(await report).toEqual({ kind: 'complete', failures: [] })
  expect(log).toEqual(['server', 'job', 'database', 'cache'])
  expect(jobs.start(() => Promise.resolve())).toBe(false)
})

it('cancels jobs that take longer than the grace period', async () => {
  const { log, jobs, clock, shutdown } = startService()
  jobs.start(
    (signal) =>
      new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => {
          log.push('cancelled')
          reject(new Error('cancelled'))
        })
      }),
  )
  const report = shutdown.run()
  await clock.advanceByAsync(Duration.seconds(20))
  expect(await report).toEqual({ kind: 'complete', failures: [] })
  expect(log).toEqual(['server', 'cancelled', 'database', 'cache'])
})

it('reports a job that ignores cancellation, and keeps the database open for it', async () => {
  const { log, jobs, clock, shutdown } = startService({ cacheFails: true })
  const job = Promise.withResolvers<void>()
  jobs.start(() => job.promise)
  const report = shutdown.run()
  await clock.advanceByAsync(Duration.seconds(25))
  const incomplete = {
    kind: 'incomplete',
    stopping: ['jobs'],
    waiting: ['database', 'cache'],
    failures: [],
  }
  expect(await report).toEqual(incomplete)
  expect(log).toEqual(['server'])

  job.resolve()
  const { failures } = await shutdown.quiescence
  expect(failures).toEqual([{ component: 'cache', during: 'stop', error: new Error('cache lost') }])
  expect(log).toEqual(['server', 'database'])
  expect(await report).toEqual(incomplete)
})
