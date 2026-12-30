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

/** How a caller can follow a running operation to its end. */
interface Ending extends Pick<ExecutionHandle<unknown>, 'outcome'> {
  readonly quiescence: Quiescence
}

const OPERATION: unique symbol = Symbol('operation')
const QUIESCENCE: unique symbol = Symbol('quiescence')

/**
 * A class for the sake of its getters (ADR 0034). They read symbols instead of private fields, so
 * that a handle works through a `Proxy`. The methods are fields, so that one can be destructured.
 */
class OperationHandle implements ExecutionHandle<unknown> {
  readonly [OPERATION]: Handled
  readonly [QUIESCENCE]: Quiescence
  readonly outcome: ExecutionHandle<unknown>['outcome']
  readonly cancel: ExecutionHandle<unknown>['cancel']
  readonly waitForQuiescence: ExecutionHandle<unknown>['waitForQuiescence']

  constructor(operation: Handled, { outcome, quiescence }: Ending) {
    this[OPERATION] = operation
    this[QUIESCENCE] = quiescence
    this.outcome = outcome
    this.cancel = (reason?: unknown): void => operation.cancel(reason)
    this.waitForQuiescence = (timeout): Promise<boolean> => quiescence.wait(timeout)
    Object.freeze(this)
  }

  get operationId(): symbol {
    return this[OPERATION].operation.id
  }

  get outstandingWork(): number {
    return this[OPERATION].outstandingWork
  }

  get quiescence(): Promise<void> {
    return this[QUIESCENCE].promise
  }
}

export function createHandle(operation: Handled, ending: Ending): ExecutionHandle<unknown> {
  return new OperationHandle(operation, ending)
}
