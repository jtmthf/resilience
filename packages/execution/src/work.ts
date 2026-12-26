import type { AttemptContext } from './context.js'
import { success, type AttemptOutcome } from './outcome.js'
import type { ExecutionScope } from './scope.js'

export type Work<T> = (context: AttemptContext) => T

type WorkResult<T> =
  | { kind: 'success'; value: Awaited<T> }
  | { kind: 'pending'; promise: Promise<Awaited<T>> }

// A plain value must close admission before start() returns. Read a foreign
// thenable's method once and invoke it in a promise job, as await would.
function inspectResult<T>(value: T): WorkResult<T>
function inspectResult(value: unknown): WorkResult<unknown> {
  if (value instanceof Promise) return { kind: 'pending', promise: value }
  const then: unknown =
    value !== null && (typeof value === 'object' || typeof value === 'function')
      ? Reflect.get(value, 'then')
      : undefined
  if (typeof then !== 'function') return { kind: 'success', value }
  const promise = Promise.resolve().then(
    () =>
      new Promise((resolve, reject) => {
        Reflect.apply(then, value, [resolve, reject])
      }),
  )
  return { kind: 'pending', promise }
}

/** Runs the work and closes its scope as soon as it finishes. */
export async function captureOutcome<T>(
  work: Work<T>,
  { context, scope }: { context: AttemptContext; scope: ExecutionScope },
): Promise<AttemptOutcome<unknown>> {
  try {
    const result = inspectResult(work(context))
    return result.kind === 'success' ? result : success(await result.promise)
  } catch (error) {
    return { kind: 'failure', failureSource: 'application', error }
  } finally {
    scope.close()
  }
}
