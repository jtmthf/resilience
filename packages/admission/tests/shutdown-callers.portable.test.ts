import { createCancellationScope, DeadlineExceededError } from '@resiliencejs/cancellation'
import type { Duration } from '@resiliencejs/time'
import { createVirtualClock } from '@resiliencejs/time/testing'
import { describe, expect, it } from '@fixture/test-runner'
import { Shutdown, ShutdownError, type ShutdownReport } from '../src/index.js'
import { lateScope } from './late-clock.js'
import { controlled, started } from './shutdown-components.js'

const budgets = { grace: '10s', cancellationWait: '2s' } as const
const reasonOf = (wait: Promise<unknown>) =>
  wait.then(
    () => 'fulfilled',
    (reason: unknown) => reason,
  )

describe('the callers of a shutdown', () => {
  it('share one shutdown and its report', async () => {
    const jobs = controlled()
    const shutdown = new Shutdown({ ...budgets, stages: [{ jobs }] })
    const waits = [shutdown.run(), shutdown.run()]
    expect(started(jobs)).toEqual([1])
    jobs.finish()
    const [first, second] = await Promise.all(waits)
    expect(first).toBe(second)
    expect(await shutdown.run()).toBe(first)
    expect(started(jobs)).toEqual([1])
  })

  it.each(['signal', 'scope'] as const)(
    'can interrupt their own wait by a %s, which changes nothing else',
    async (kind) => {
      const jobs = controlled()
      const shutdown = new Shutdown({ ...budgets, stages: [{ jobs }] })
      const abort = new AbortController()
      const scope = createCancellationScope()
      const interrupted = reasonOf(
        shutdown.run(kind === 'signal' ? { signal: abort.signal } : { scope }),
      )
      const other = shutdown.run()
      if (kind === 'signal') abort.abort('impatient')
      else scope.cancel('impatient')
      expect(await interrupted).toBe('impatient')
      expect(shutdown.snapshot()).toMatchObject({ state: 'stopping', stopping: ['jobs'] })
      expect(jobs.cancelled).toBe(0)
      jobs.finish()
      expect(await other).toEqual({ kind: 'complete', failures: [] })
    },
  )

  it('begin the shutdown even if their wait was interrupted before', async () => {
    const jobs = controlled()
    const shutdown = new Shutdown({ ...budgets, stages: [{ jobs }] })
    expect(await reasonOf(shutdown.run({ signal: AbortSignal.abort('early') }))).toBe('early')
    expect(started(jobs)).toEqual([1])
  })

  it('learn of a deadline that expired before the report, even if its timer is late', async () => {
    const jobs = controlled()
    const shutdown = new Shutdown({ ...budgets, stages: [{ jobs }] })
    const { scope, expire } = lateScope()
    const joined: Promise<ShutdownReport>[] = []
    scope.signal.addEventListener('abort', () => joined.push(shutdown.run()))
    const overdue = reasonOf(shutdown.run({ scope }))
    const other = shutdown.run()
    expire()
    jobs.finish()
    expect(await overdue).toBeInstanceOf(DeadlineExceededError)
    expect(await Promise.all(joined)).toEqual([await other])
    expect(joined).toHaveLength(1)
  })

  it('can be a component, which joins the shutdown instead of beginning another', async () => {
    const calls: string[] = []
    const joined: Promise<ShutdownReport>[] = []
    const shutdown: Shutdown<'jobs'> = new Shutdown({
      ...budgets,
      stages: [
        {
          jobs: () => {
            calls.push('jobs')
            joined.push(shutdown.run())
          },
        },
      ],
    })
    const report = await shutdown.run()
    expect(calls).toEqual(['jobs'])
    expect(await joined[0]).toBe(report)
  })
})

describe('a time source that fails', () => {
  const broken = new Error('no timers')

  it('at the start leaves everything running, so that the shutdown can be tried again', async () => {
    const jobs = controlled()
    const clock = createVirtualClock()
    let fails = true
    const time = {
      schedule: (delay: Duration, callback: () => void) => {
        if (fails) throw broken
        return clock.schedule(delay, callback)
      },
    }
    const shutdown = new Shutdown({ ...budgets, stages: [{ jobs }], time })
    expect(await reasonOf(shutdown.run())).toBe(broken)
    expect(started(jobs)).toEqual([0])
    expect(shutdown.snapshot().state).toBe('ready')
    fails = false
    void shutdown.run()
    expect(started(jobs)).toEqual([1])
  })

  it('after the grace period still cancels, and reports at once', async () => {
    const jobs = controlled()
    const clock = createVirtualClock()
    const log: string[] = []
    const delays: Duration[] = []
    const time = {
      schedule: (delay: Duration, callback: () => void) => {
        if (delays.push(delay) > 1) throw broken
        return clock.schedule(delay, callback)
      },
    }
    const shutdown = new Shutdown({
      ...budgets,
      stages: [{ jobs }],
      time,
      onEvent: (event) =>
        log.push(event.type === 'timer.failed' ? String(event.error) : event.type),
    })
    const report = shutdown.run()
    await clock.runAllAsync()
    expect(await report).toMatchObject({ kind: 'incomplete', stopping: ['jobs'] })
    expect(jobs.cancelled).toBe(1)
    expect(log).toEqual([
      'shutdown.started',
      'component.stopping',
      'shutdown.cancelling',
      'Error: no timers',
      'shutdown.incomplete',
    ])
    jobs.finish()
    expect(await shutdown.quiescence).toEqual({ kind: 'complete', failures: [] })
  })

  it('cannot keep back the report by failing to cancel a timer', async () => {
    const time = {
      schedule: () => ({
        cancel() {
          throw broken
        },
      }),
    }
    const shutdown = new Shutdown({ ...budgets, stages: [], time })
    expect(await shutdown.run()).toEqual({ kind: 'complete', failures: [] })
  })
})

describe('a shutdown declared with await using', () => {
  it('runs at the end of the block', async () => {
    const calls: string[] = []
    {
      await using _shutdown = new Shutdown({
        ...budgets,
        stages: [{ jobs: () => void calls.push('stopped') }],
      })
      calls.push('block')
    }
    expect(calls).toEqual(['block', 'stopped'])
  })

  it('throws the report if a component failed', async () => {
    const shutdown = new Shutdown({
      ...budgets,
      stages: [{ jobs: () => Promise.reject(new Error('broken')), cache: () => {} }],
    })
    const error = await reasonOf(shutdown[Symbol.asyncDispose]())
    if (!ShutdownError.is(error)) throw new Error('Expected a ShutdownError')
    expect(error.message).toBe('Components failed to stop: jobs')
    expect(error.report).toBe(await shutdown.run())
  })

  it('throws the report if a component is still running', async () => {
    const jobs = controlled()
    const clock = createVirtualClock()
    const shutdown = new Shutdown({ ...budgets, stages: [{ jobs }], time: clock })
    const disposal = reasonOf(shutdown[Symbol.asyncDispose]())
    await clock.runAllAsync()
    const error = await disposal
    if (!ShutdownError.is(error)) throw new Error('Expected a ShutdownError')
    expect(error.message).toBe('The shutdown is incomplete. Still stopping: jobs')
    expect(error.report).toMatchObject({ kind: 'incomplete', stopping: ['jobs'] })
  })
})
