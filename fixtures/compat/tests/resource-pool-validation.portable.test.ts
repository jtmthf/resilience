import { expect, it } from '@fixture/test-runner'
import { Database, type Connection } from './resource-pool-validation-example.ts'

/** Connections that log what happens to them. `drop` and `reset` fail as their names suggest. */
function connector() {
  const events: string[] = []
  let opened = 0
  const connect = (): Promise<Connection> => {
    const id = ++opened
    let alive = true
    let broken = false
    events.push(`open ${id}`)
    return Promise.resolve({
      query: (sql: string) => {
        if (sql === 'syntax error') return Promise.reject(new Error(sql))
        if (sql === 'reset') {
          broken = true
          return Promise.reject(new Error(sql))
        }
        // The server goes away after it answers, so only the next ping can tell.
        if (sql === 'drop') alive = false
        return Promise.resolve(`${sql} on ${id}`)
      },
      ping: () => {
        events.push(`ping ${id}`)
        return Promise.resolve(alive)
      },
      get broken() {
        return broken
      },
      close: () => {
        events.push(`close ${id}`)
        return Promise.resolve()
      },
    })
  }
  return { connect, events }
}

it('replaces a connection that the server dropped while it was idle', async () => {
  const { connect, events } = connector()
  const database = new Database(connect, 1)
  expect(await database.query('drop')).toBe('drop on 1')
  expect(await database.query('select')).toBe('select on 2')
  expect(events).toEqual(['open 1', 'ping 1', 'close 1', 'open 2'])
})

it('keeps a connection after a rejected query but not after a broken one', async () => {
  const { connect, events } = connector()
  const database = new Database(connect, 1)
  await expect(database.query('syntax error')).rejects.toThrow('syntax error')
  await expect(database.query('reset')).rejects.toThrow('reset')
  expect(await database.query('select')).toBe('select on 2')
  expect(events).toEqual(['open 1', 'ping 1', 'close 1', 'open 2'])
})
