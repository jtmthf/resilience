import type { Lease } from '../src/index.js'
import { microtasks } from './microtasks.js'

/** Long enough for settled lifecycle work to reach a caller. */
export const settle = (): Promise<void> => microtasks(10)

export interface TrackedLease<T> {
  outcome: unknown
  lease?: Lease<T>
}

/** What became of an acquisition: its resource, its rejection reason or `pending`. */
export function track<T>(wait: Promise<Lease<T>>): TrackedLease<T> {
  const result: TrackedLease<T> = { outcome: 'pending' }
  wait.then(
    (lease) => {
      result.outcome = lease.value
      result.lease = lease
    },
    (reason: unknown) => {
      result.outcome = reason
    },
  )
  return result
}
