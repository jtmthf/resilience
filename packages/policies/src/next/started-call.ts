import { CancellationError } from '@resiliencejs/cancellation'
import type { InterruptibleRun } from './interruptible-run.js'
import type { Scope } from './scope.js'

/** Work that has started. */
export interface StartedCall<T> {
  /**
   * What the caller gets. It can settle while the work is still running. A failure that nobody
   * handles is not reported, because `stopped` tells of it too.
   */
  readonly result: Promise<T>
  /**
   * Resolves once the work has really stopped, with how it ended. After a timeout, that can be a
   * late success. Never rejects.
   */
  readonly stopped: Promise<PromiseSettledResult<T>>
  /**
   * Rejects the result at once, unless it has settled, and aborts the signal of the work. Without
   * a reason, both get a `CancellationError`.
   */
  readonly cancel: (reason?: unknown) => void
}

/** Gives a caller control over the run of a scope. */
export function startedCall<T>(
  { result, stopped }: InterruptibleRun<T>,
  scope: Scope<T>,
): StartedCall<T> {
  result.catch(() => {})
  return {
    result,
    stopped,
    cancel: (reason = new CancellationError('The call was cancelled')) => scope.cancel(reason),
  }
}
