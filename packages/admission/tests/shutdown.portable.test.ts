import { Duration } from '@resiliencejs/time'
import { createVirtualClock } from '@resiliencejs/time/testing'
import { describe, expect, it } from '@fixture/test-runner'
import { Shutdown, type ShutdownOptions } from '../src/index.js'
import { budgets, controlled, started } from './shutdown-components.js'

describe('the stages of a shutdown', () => {
  it('begin in order, each once everything in the one before has stopped', async () => {
    const [server, jobs, database] = [controlled(), controlled(), controlled()]
    const shutdown = new Shutdown({
      ...budgets,
      stages: [{ server: server.stop, jobs: jobs.stop }, { database: database.stop }],
    })
    expect(shutdown.snapshot()).toEqual({
      state: 'ready',
      stopping: [],
      waiting: ['server', 'jobs', 'database'],
      failures: [],
    })
    const report = shutdown.run()
    expect(started(server, jobs, database)).toEqual([1, 1, 0])
    server.finish()
    await Promise.resolve()
    expect(shutdown.snapshot()).toEqual({
      state: 'stopping',
      stopping: ['jobs'],
      waiting: ['database'],
      failures: [],
    })
    jobs.finish()
    await database.called
    database.finish()
    expect(await report).toEqual({ kind: 'complete', failures: [] })
    expect(await shutdown.quiescence).toBe(await report)
    expect(shutdown.snapshot()).toMatchObject({ state: 'complete', stopping: [], waiting: [] })
  })

  it('go on after a failure, which the report names', async () => {
    const calls: string[] = []
    const shutdown = new Shutdown({
      ...budgets,
      stages: [
        {
          server: () => {
            throw new Error('thrown')
          },
          jobs: () => Promise.reject(new Error('rejected')),
          cache: () => void calls.push('cache'),
        },
        { database: () => void calls.push('database') },
      ],
    })
    expect(await shutdown.run()).toEqual({
      kind: 'complete',
      failures: [
        { component: 'server', during: 'stop', error: new Error('thrown') },
        { component: 'jobs', during: 'stop', error: new Error('rejected') },
      ],
    })
    expect(calls).toEqual(['cache', 'database'])
  })

  it('stop at once if no component has anything to wait for', () => {
    const calls: string[] = []
    const shutdown = new Shutdown({
      ...budgets,
      stages: [
        { first: () => void calls.push('first') },
        {},
        { last: () => void calls.push('last') },
      ],
    })
    void shutdown.run()
    expect(calls).toEqual(['first', 'last'])
    expect(shutdown.snapshot().state).toBe('complete')
  })

  it('can be empty or leave out a component that does not exist', async () => {
    const shutdown = new Shutdown({ ...budgets, stages: [{ cache: undefined }] })
    expect(await shutdown.run()).toEqual({ kind: 'complete', failures: [] })
    expect(await new Shutdown({ ...budgets, stages: [] }).run()).toMatchObject({ kind: 'complete' })
  })
})

describe('the budgets of a shutdown', () => {
  const second = Duration.seconds(1)
  function timed(stages: ShutdownOptions['stages']) {
    const clock = createVirtualClock()
    return { clock, shutdown: new Shutdown({ ...budgets, stages, time: clock }) }
  }

  it('ask only the components that are still stopping after the grace period to cancel', async () => {
    const [server, jobs, database] = [controlled(), controlled(), controlled()]
    const { clock, shutdown } = timed([{ server, jobs }, { database }])
    const report = shutdown.run()
    server.finish()
    await clock.advanceByAsync(second.multiply(9))
    expect(jobs.cancelled).toBe(0)
    await clock.advanceByAsync(second)
    expect([server.cancelled, jobs.cancelled, database.cancelled]).toEqual([0, 1, 0])
    expect(shutdown.snapshot()).toMatchObject({ state: 'cancelling', stopping: ['jobs'] })
    jobs.finish()
    database.finish()
    expect(await report).toEqual({ kind: 'complete', failures: [] })
    expect(clock.pendingTimerCount).toBe(0)
  })

  it('end with a report of what is left, whose resources stay open until the work has finished', async () => {
    const [jobs, cleanup, database] = [controlled(), controlled(), controlled()]
    const { clock, shutdown } = timed([{ jobs, cleanup: cleanup.stop }, { database }])
    const reported = shutdown.run()
    cleanup.fail(new Error('early'))
    await clock.advanceByAsync(second.multiply(12))
    const report = await reported
    const left = {
      kind: 'incomplete',
      stopping: ['jobs'],
      waiting: ['database'],
      failures: [{ component: 'cleanup', during: 'stop', error: new Error('early') }],
    }
    expect(report).toEqual(left)
    expect(started(database)).toEqual([0])
    expect(shutdown.snapshot().state).toBe('incomplete')
    expect(clock.pendingTimerCount).toBe(0)

    jobs.fail(new Error('late'))
    database.finish()
    expect(await shutdown.quiescence).toEqual({
      kind: 'complete',
      failures: [...left.failures, { component: 'jobs', during: 'stop', error: new Error('late') }],
    })
    expect(database.cancelled).toBe(1)
    expect(report).toEqual(left)
    expect(await shutdown.run()).toBe(report)
    for (const value of [report, report.failures, report.failures[0]])
      expect(Object.isFrozen(value)).toBe(true)
  })

  it('count the time to cancel from the cancellation, even if the timer of the grace period is late', async () => {
    const jobs = controlled()
    const { clock, shutdown } = timed([{ jobs }])
    void shutdown.run()
    clock.advanceBy(second.multiply(10))
    await clock.advanceByAsync(second)
    expect(shutdown.snapshot().state).toBe('cancelling')
    await clock.advanceByAsync(second)
    expect(shutdown.snapshot().state).toBe('incomplete')
  })

  it('wait for a cancellation as well, because it can use the same resources', async () => {
    const jobs = controlled()
    const killed = Promise.withResolvers<void>()
    const database = controlled()
    const { clock, shutdown } = timed([
      { jobs: { stop: jobs.stop, cancel: () => killed.promise } },
      { database: database.stop },
    ])
    void shutdown.run()
    await clock.advanceByAsync(second.multiply(10))
    jobs.finish()
    await clock.advanceByAsync(second)
    expect(shutdown.snapshot()).toMatchObject({ stopping: ['jobs'], waiting: ['database'] })
    killed.reject(new Error('unreachable'))
    await database.called
    expect(shutdown.snapshot().failures).toEqual([
      { component: 'jobs', during: 'cancel', error: new Error('unreachable') },
    ])
  })

  it('cancel once even if they run out while components are being asked to stop', () => {
    const clock = createVirtualClock()
    const [slow, other] = [controlled(), controlled()]
    const shutdown = new Shutdown({
      ...budgets,
      time: clock,
      stages: [
        {
          slow: {
            stop: () => {
              clock.advanceBy(second.multiply(10))
              return slow.stop()
            },
            cancel: slow.cancel,
          },
          other,
        },
      ],
    })
    void shutdown.run()
    expect([slow.cancelled, other.cancelled]).toEqual([1, 1])
  })

  it('leave a component running whose cancellation throws', async () => {
    const jobs = controlled()
    const error = new Error('cannot cancel')
    const { clock, shutdown } = timed([
      {
        jobs: {
          stop: jobs.stop,
          cancel: () => {
            throw error
          },
        },
      },
    ])
    void shutdown.run()
    await clock.advanceByAsync(second.multiply(10))
    expect(shutdown.snapshot()).toMatchObject({
      stopping: ['jobs'],
      failures: [{ component: 'jobs', during: 'cancel', error }],
    })
  })
})

/** Its method is not a property of the object, so nothing would list it. */
class Services {
  server(): void {}
}

it.each([
  ['grace', { grace: '10 parsecs' }, RangeError],
  ['cancellationWait', { cancellationWait: 2 }, TypeError],
  ['time', { time: {} }, TypeError],
  ['onEvent', { onEvent: 'log' }, TypeError],
  ['stages', { stages: { server: () => {} } }, TypeError],
  ['a stage without names', { stages: [() => {}] }, TypeError],
  ['a stage that is a list', { stages: [[() => {}]] }, TypeError],
  ['a null stage', { stages: [null] }, TypeError],
  ['a stage with methods', { stages: [new Services()] }, TypeError],
  ['a component', { stages: [{ server: 'close' }] }, TypeError],
  ['stop', { stages: [{ server: { cancel: () => {} } }] }, TypeError],
  ['cancel', { stages: [{ server: { stop: () => {}, cancel: true } }] }, TypeError],
  ['a repeated name', { stages: [{ a: () => {} }, { a: () => {} }] }, TypeError],
] as const)('refuses an invalid %s', (...[, invalid, type]) => {
  const options = { ...budgets, stages: [], ...invalid } as unknown as ShutdownOptions
  expect(() => new Shutdown(options)).toThrow(type)
})
