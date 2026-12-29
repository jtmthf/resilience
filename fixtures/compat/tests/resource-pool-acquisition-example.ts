import { ResourcePool, type CreateContext, type WaitOptions } from '@resiliencejs/sync'

export interface Connection {
  readonly query: (sql: string) => Promise<string>
  readonly close: () => Promise<void>
}

/** Runs queries over a few connections, in arrival order. */
export class Database {
  readonly #connections: ResourcePool<Connection>

  /** `connect` should give up when its signal aborts. */
  constructor(connect: (context: CreateContext) => Promise<Connection>, maxConnections: number) {
    this.#connections = new ResourcePool({
      max: maxConnections,
      create: ({ signal }) => connect({ signal }),
      destroy: (connection) => connection.close(),
    })
  }

  /** Interrupting it skips the query unless it has already started. */
  query(sql: string, options?: WaitOptions): Promise<string> {
    return this.#connections.use((connection) => connection.query(sql), options)
  }

  /** Whether another query would have to wait for one that is running. */
  get saturated(): boolean {
    const { idle, size, capacity } = this.#connections
    return idle === 0 && size === capacity
  }

  /** Rejects queries that have yet to start. Each connection closes once its query finishes. */
  close(options?: WaitOptions): Promise<void> {
    return this.#connections.close(options)
  }
}
