import { compose, readOnly, timeout, type ExecutionOptions } from '@resiliencejs/core'
import { withTaskGroup, type ResourcePool } from '@resiliencejs/sync'

const queries = compose(timeout('2s'))

export interface Connection {
  query(sql: string, signal: AbortSignal): Promise<number>
}

/** Count orders and returns together. A connection goes back only after both queries stop. */
export function countActivity(
  pool: ResourcePool<Connection>,
  { runtime }: Pick<ExecutionOptions, 'runtime'> = {},
): Promise<{ orders: number; returns: number }> {
  return pool.use((connection) =>
    withTaskGroup(async (group) => {
      const count = (table: string): Promise<number> =>
        group.track(() =>
          queries.start(({ signal }) => connection.query(`select count(*) from ${table}`, signal), {
            semantics: readOnly(),
            runtime,
          }),
        )
      const [orders, returns] = await Promise.all([count('orders'), count('returns')])
      return { orders, returns }
    }),
  )
}
