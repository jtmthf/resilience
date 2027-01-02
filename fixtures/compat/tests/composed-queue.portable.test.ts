import { ClosedError } from '@resiliencejs/sync'
import { Duration } from '@resiliencejs/time'
import { createVirtualClock } from '@resiliencejs/time/testing'
import { expect, it } from '@fixture/test-runner'
import { ScanBacklog, type Upload } from './composed-queue-example.ts'

/** `backup('acme/a1', 300)` has the tenant `acme`. */
const backup = (name: string, megabytes: number): Upload => ({
  tenant: name.split('/')[0] ?? name,
  name,
  megabytes,
  interactive: false,
})
const interactive = (name: string, megabytes: number): Upload => ({
  ...backup(name, megabytes),
  interactive: true,
})

function observedBacklog() {
  const time = createVirtualClock()
  const log: string[] = []
  const backlog = new ScanBacklog({
    maxUploads: 10,
    maxMegabytes: 1_000,
    skip: ({ name }, reason) => void log.push(`${name} ${reason}`),
    onPressure: (isHigh) => log.push(isHigh ? 'hold back' : 'go on'),
    time,
  })
  const scanAll = async () => {
    const scanned: string[] = []
    backlog.close()
    await backlog.work(async ({ name }) => void scanned.push(name))
    return scanned
  }
  return { backlog, log, scanAll, time }
}

it('replaces several backups at once and keeps the uploads of other tenants', async () => {
  const { backlog, log, scanAll } = observedBacklog()
  await backlog.submit(backup('acme/a1', 300))
  await backlog.submit(backup('acme/a2', 300))
  await backlog.submit(backup('bolt/b1', 300))
  expect(log).toEqual(['hold back'])
  await backlog.submit(interactive('acme/a3', 600))
  expect(log).toEqual(['hold back', 'acme/a1 overflow', 'acme/a2 overflow'])
  // Nobody can evict this for bolt, so its producer waits and keeps the upload.
  const waiting = backlog.submit(interactive('bolt/b2', 500))
  expect(await scanAll()).toEqual(['bolt/b1', 'acme/a3'])
  await expect(waiting).rejects.toThrow(ClosedError)
})

it('lets tenants take turns and lets a backup overtake later interactive uploads', async () => {
  const { backlog, scanAll, time } = observedBacklog()
  await backlog.submit(backup('acme/old backup', 100))
  time.advanceBy(Duration.seconds(61))
  for (const name of ['acme/a1', 'acme/a2']) await backlog.submit(interactive(name, 100))
  await backlog.submit(backup('bolt/new backup', 100))
  await backlog.submit(interactive('bolt/b1', 100))
  expect(await scanAll()).toEqual([
    'acme/old backup',
    'bolt/b1',
    'acme/a1',
    'bolt/new backup',
    'acme/a2',
  ])
})

it('drops interactive uploads that are out of date, which lets the next producer in', async () => {
  const { backlog, log, scanAll, time } = observedBacklog()
  await backlog.submit(interactive('acme/late', 900))
  const controller = new AbortController()
  const abandoned = backlog.submit(backup('acme/abandoned', 600), { signal: controller.signal })
  const waiting = backlog.submit(backup('bolt/patient', 200))
  controller.abort('gone')
  await expect(abandoned).rejects.toBe('gone')
  time.advanceBy(Duration.minutes(5))
  await waiting
  expect(log).toEqual(['hold back', 'go on', 'acme/late expired'])
  expect(await scanAll()).toEqual(['bolt/patient'])
  expect(time.pendingTimerCount).toBe(0)
})
