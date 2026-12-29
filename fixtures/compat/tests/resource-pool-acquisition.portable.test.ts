import { expect, it } from '@fixture/test-runner'
import { ClosedError } from '@resiliencejs/sync'
import { Database, type Connection } from './resource-pool-acquisition-example.ts'

it('gives a connection that opened too late for one query to the next', async () => {
  const opening = Promise.withResolvers<Connection>()
  const signals: AbortSignal[] = []
  const events: string[] = []
  const database = new Database(({ signal }) => {
    signals.push(signal)
    return opening.promise
  }, 1)
  const controller = new AbortController()
  const abandoned = database.query('abandoned', { signal: controller.signal })
  const next = database.query('next')
  expect(database.saturated).toBe(true)

  controller.abort('timed out')
  await expect(abandoned).rejects.toBe('timed out')
  expect(signals.map(({ reason }): unknown => reason)).toEqual(['timed out'])

  // This connection finished opening anyway, so the pool keeps it.
  opening.resolve({
    query: (sql) => {
      events.push(sql)
      return Promise.resolve(`${sql} done`)
    },
    close: () => {
      events.push('closed')
      return Promise.resolve()
    },
  })
  expect(await next).toBe('next done')
  expect(database.saturated).toBe(false)

  const last = database.query('last')
  const closing = database.close()
  expect(events).toEqual(['next', 'last'])
  expect(await last).toBe('last done')
  expect(events).toEqual(['next', 'last', 'closed'])
  await expect(database.query('refused')).rejects.toBeInstanceOf(ClosedError)
  await closing
})
