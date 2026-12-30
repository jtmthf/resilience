import type { Duration } from '@resiliencejs/time'
import type { ClassifiedOutcome } from './classification.js'
import type { OperationInfo } from './identity.js'
import type { Quiescence } from './quiescence.js'

export interface ExecutionHandle<T> {
  readonly operationId: symbol
  cancel(reason?: unknown): void
  readonly outcome: Promise<ClassifiedOutcome<T>>
  /** Number of physical attempts that have yet to finish. */
  readonly outstandingWork: number
  /** Resolves after settlement, outstanding work and scope cleanup. */
  readonly quiescence: Promise<void>
  /** Returns false if the wait expires. Does not cancel work. */
  waitForQuiescence(timeout: Duration): Promise<boolean>
}

/** The part of a running operation that its handle exposes. */
interface Handled {
  readonly operation: Pick<OperationInfo, 'id'>
  readonly outstandingWork: number
  cancel(reason: unknown): void
}

/**
 * A class rather than an object literal, because the getters of a literal, with all that they
 * captured, stay in memory until V8 runs a full collection. That would keep every finished
 * operation until then. The methods are fields, so that a handle can be destructured.
 */
export class OperationHandle implements ExecutionHandle<unknown> {
  readonly #operation: Handled
  readonly #quiescence: Quiescence
  readonly outcome: ExecutionHandle<unknown>['outcome']
  readonly cancel: ExecutionHandle<unknown>['cancel']
  readonly waitForQuiescence: ExecutionHandle<unknown>['waitForQuiescence']

  constructor(
    operation: Handled,
    {
      outcome,
      quiescence,
    }: {
      readonly outcome: ExecutionHandle<unknown>['outcome']
      readonly quiescence: Quiescence
    },
  ) {
    this.#operation = operation
    this.#quiescence = quiescence
    this.outcome = outcome
    this.cancel = (reason?: unknown): void => operation.cancel(reason)
    this.waitForQuiescence = (timeout): Promise<boolean> => quiescence.wait(timeout)
    Object.freeze(this)
  }

  get operationId(): symbol {
    return this.#operation.operation.id
  }

  get outstandingWork(): number {
    return this.#operation.outstandingWork
  }

  get quiescence(): Promise<void> {
    return this.#quiescence.promise
  }
}
