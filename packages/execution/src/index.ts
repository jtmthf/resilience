import type { MonotonicInstant } from '@resilience/time'
import { systemClock } from '@resilience/time/system'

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

type Work<T> = (context: AttemptContext) => T

export type Outcome<T> =
  | { readonly kind: 'success'; readonly value: T }
  | { readonly kind: 'failure'; readonly error: unknown }

export async function executeOutcome<T>(work: Work<T>): Promise<Outcome<Awaited<T>>> {
  const operation = Object.freeze({
    id: Symbol('operation'),
    startedAt: systemClock.monotonicNow(),
  })
  const attempt = Object.freeze({
    id: Symbol('attempt'),
    operationId: operation.id,
    number: 1,
    type: 'initial',
    startedAt: systemClock.monotonicNow(),
  })
  const context = Object.freeze({ operation, attempt })
  try {
    return { kind: 'success', value: await work(context) }
  } catch (error) {
    return { kind: 'failure', error }
  }
}

export async function execute<T>(work: Work<T>): Promise<Awaited<T>> {
  const outcome = await executeOutcome(work)
  if (outcome.kind === 'failure') throw outcome.error
  return outcome.value
}

export interface Pipeline {
  readonly execute: typeof execute
  readonly executeOutcome: typeof executeOutcome
}

export function compose(): Pipeline {
  return Object.freeze({ execute, executeOutcome })
}
