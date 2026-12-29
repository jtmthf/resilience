import { ResourcePool, type WaitOptions } from '@resiliencejs/sync'

export interface Connection {
  readonly query: (sql: string) => Promise<string>
  /** Whether the server still answers. Gives up after a second. */
  readonly ping: () => Promise<boolean>
  /** Whether a query failed in a way that leaves the connection unusable. */
  readonly broken: boolean
  readonly close: () => Promise<void>
}

/** Runs queries over connections that the server can drop at any time. */
export class Database {
  readonly #connections: ResourcePool<Connection>

  constructor(connect: () => Promise<Connection>, maxConnections: number) {
    this.#connections = new ResourcePool({
      max: maxConnections,
      create: connect,
      validate: (connection) => connection.ping(),
      destroy: (connection) => connection.close(),
    })
  }

  /** A rejected query keeps its connection, unless it broke it. */
  query(sql: string, options?: WaitOptions): Promise<string> {
    return this.#connections.use(async (connection, lease) => {
      try {
        return await connection.query(sql)
      } finally {
        if (connection.broken) lease.invalidate()
      }
    }, options)
  }
}
