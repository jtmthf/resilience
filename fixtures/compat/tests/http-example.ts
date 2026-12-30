import { createCancellationScope } from '@resiliencejs/cancellation'
import {
  compose,
  readOnly,
  retry,
  Singleflight,
  timeout,
  type Deadline,
  type Semaphore,
  type TimeSource,
} from '@resiliencejs/core'
import type { ResourcePool } from '@resiliencejs/sync'

export interface HttpSession {
  /**
   * Returns the complete body. Settle only when the session is safe to reuse,
   * even on rejection or cancellation.
   */
  get(url: string, signal: AbortSignal): Promise<string>
}

interface Batch {
  readonly slots: Semaphore
  readonly sessions: ResourcePool<HttpSession>
  readonly deadline: Deadline
  readonly time: TimeSource
}

const reads = compose(retry(), timeout('1s'))

/** Coalesce identical GETs within one batch, sharing its absolute deadline. */
export async function readPages(
  urls: readonly string[],
  { slots, sessions, deadline, time }: Batch,
): Promise<string[]> {
  // One expiry interrupts all queues before a departing request can hand off its slot.
  using scope = createCancellationScope({ deadline, time })
  await using flights = new Singleflight<string, string>()
  const read = (url: string): Promise<string> =>
    flights.run(url, (flight) =>
      reads.execute(
        ({ signal }) =>
          slots.run(() => sessions.use((session) => session.get(url, signal), { signal, scope }), {
            signal,
            scope,
          }),
        { semantics: readOnly(), signal: flight.signal, deadline, runtime: { time } },
      ),
    )
  return await Promise.all(urls.map(read))
}
