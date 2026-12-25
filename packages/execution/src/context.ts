import type { MonotonicInstant } from '@resilience/time'

/** Immutable identities and start times for a single invocation of the work. */
export interface AttemptContext {
  readonly operation: {
    readonly id: symbol
    readonly startedAt: MonotonicInstant
  }
  readonly attempt: {
    readonly id: symbol
    readonly operationId: symbol
    readonly number: number
    readonly type: 'initial'
    readonly startedAt: MonotonicInstant
  }
}
