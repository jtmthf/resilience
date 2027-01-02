import { createVirtualClock } from '@resiliencejs/time/testing'
import { describe, expect, it } from '@fixture/test-runner'
import { Shutdown, type ShutdownEvent, type ShutdownStage } from '../src/index.js'
import { budgets, controlled } from './shutdown-components.js'

function describeEvent(event: ShutdownEvent): string {
  if (event.type === 'component.failed')
    return `${event.type} ${event.component} ${event.during} ${String(event.error)}`
  if ('component' in event) return `${event.type} ${event.component}`
  return 'report' in event ? `${event.type} ${event.report.failures.length}` : event.type
}

function observed(
  stages: readonly ShutdownStage[],
  react: (event: ShutdownEvent) => unknown = () => {},
) {
  const log: string[] = []
  const clock = createVirtualClock()
  const shutdown = new Shutdown({
    ...budgets,
    stages,
    time: clock,
    onEvent: (event) => {
      log.push(describeEvent(event))
      expect(Object.isFrozen(event)).toBe(true)
      return react(event)
    },
  })
  return { log, clock, shutdown }
}

describe('the events of a shutdown', () => {
  it('follow every component, and go on after an incomplete report', async () => {
    const [jobs, database] = [controlled(), controlled()]
    const { log, clock, shutdown } = observed([{ jobs }, { database }])
    void shutdown.run()
    await clock.runAllAsync()
    jobs.fail('late')
    database.finish()
    await shutdown.quiescence
    expect(log).toEqual([
      'shutdown.started',
      'component.stopping jobs',
      'shutdown.cancelling',
      'shutdown.incomplete 0',
      'component.failed jobs stop late',
      'component.stopped jobs',
      'component.stopping database',
      'component.stopped database',
      'shutdown.completed 1',
    ])
  })

  it('arrive before anyone can learn of the change in another way', async () => {
    const jobs = controlled()
    const { log, shutdown } = observed([{ jobs }])
    void shutdown.run()
    const seen = shutdown.quiescence.then(() => [...log])
    jobs.finish()
    expect((await seen).slice(2)).toEqual(['component.stopped jobs', 'shutdown.completed 0'])
  })

  it.each([
    [
      'throws',
      () => {
        throw new Error('broken observer')
      },
    ],
    ['rejects', () => Promise.reject(new Error('broken observer'))],
  ])('are unaffected by an observer that %s', async (_name, react) => {
    const { log, shutdown } = observed([{ jobs: () => {} }], react)
    expect(await shutdown.run()).toEqual({ kind: 'complete', failures: [] })
    expect(log).toHaveLength(4)
  })

  it('cannot interrupt the wait for a shutdown that is already complete', async () => {
    const abort = new AbortController()
    const { shutdown } = observed([{ jobs: () => {} }], () => abort.abort('late'))
    expect(await shutdown.run({ signal: abort.signal })).toMatchObject({ kind: 'complete' })
  })

  it('cannot interrupt a wait that received its report', async () => {
    const abort = new AbortController()
    const jobs = controlled()
    const { clock, shutdown } = observed([{ jobs }], ({ type }) => {
      if (type === 'shutdown.incomplete') abort.abort('late')
    })
    const report = shutdown.run({ signal: abort.signal })
    await clock.runAllAsync()
    expect(await report).toMatchObject({ kind: 'incomplete' })
  })
})
