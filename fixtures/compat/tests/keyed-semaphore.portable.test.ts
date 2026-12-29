import { expect, it } from '@fixture/test-runner'
import { Reports, type Report } from './keyed-semaphore-example.ts'

/** Reports of up to four queries per tenant. Those of `busy` finish only when `finish` is called. */
function open() {
  const finished = Promise.withResolvers<void>()
  const started: string[] = []
  const reports = new Reports(async ({ tenant, queries }) => {
    started.push(`${tenant} ${queries}`)
    if (tenant === 'busy') await finished.promise
    return `${tenant} report`
  }, 4)
  return { reports, started, finish: () => finished.resolve() }
}

const busy = (queries: number): Report => ({ tenant: 'busy', queries })

it('builds reports for other tenants while one is saturated', async () => {
  const { reports, started, finish } = open()
  const large = reports.build(busy(3))
  const waiting = [reports.build(busy(2)), reports.build(busy(1))]
  expect(await reports.build({ tenant: 'quiet', queries: 4 })).toBe('quiet report')
  // The smallest report would fit, but it arrived after a larger one.
  expect(started).toEqual(['busy 3', 'quiet 4'])
  finish()
  expect(await Promise.all([large, ...waiting])).toEqual(Array(3).fill('busy report'))
  expect(started).toEqual(['busy 3', 'quiet 4', 'busy 2', 'busy 1'])
  expect(reports.activeTenants).toBe(0)
})

it('holds the queries of an immediate report until it finishes', async () => {
  const { reports, finish } = open()
  const first = reports.tryBuild(busy(3))
  expect(await reports.tryBuild(busy(2))).toBeUndefined()
  expect(await reports.tryBuild({ tenant: 'quiet', queries: 2 })).toBe('quiet report')
  finish()
  expect(await first).toBe('busy report')
  expect(await reports.tryBuild(busy(4))).toBe('busy report')
  expect(reports.activeTenants).toBe(0)
})

it('lets smaller reports through when a larger one is interrupted', async () => {
  const { reports, started, finish } = open()
  const controller = new AbortController()
  const first = reports.build(busy(3))
  const interrupted = reports.build(busy(4), { signal: controller.signal })
  const last = reports.build(busy(1))
  controller.abort('stopped')
  await expect(interrupted).rejects.toBe('stopped')
  finish()
  expect(await Promise.all([first, last])).toEqual(['busy report', 'busy report'])
  expect(started).toEqual(['busy 3', 'busy 1'])
})

it('rejects a report that no tenant could ever build', async () => {
  const { reports, started } = open()
  await expect(reports.build(busy(5))).rejects.toBeInstanceOf(RangeError)
  expect(started).toEqual([])
  expect(reports.activeTenants).toBe(0)
})
