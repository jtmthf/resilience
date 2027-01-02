import { CancellationError } from '@resiliencejs/cancellation'
import { InterruptibleRun } from './interruptible-run.js'
import type { Enter } from './run.js'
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

/** Starts a call in a scope of its own. */
export function startCall<T>(enter: Enter, scope: Scope<T>): StartedCall<T> {
  const { result, stopped } = new InterruptibleRun(enter, scope)
  result.catch(() => {})
  return {
    result,
    stopped,
    cancel: (reason = new CancellationError('The call was cancelled')) => scope.cancel(reason),
  }
}
