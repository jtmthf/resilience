import type { AttemptContext } from './context.js'
import { applicationFailure, success, type WorkOutcome } from './outcome.js'

export type Work<T> = (context: AttemptContext) => T

/**
 * Calls the work and returns its promise, or its outcome if it returned a plain value or threw.
 * Nothing may join the attempt after an outcome, so the caller must close it. The attempt still
 * settles in a turn of its own, as it would after a promise, so that a caller can receive its
 * handle first.
 */
export function callWork(
  work: Work<unknown>,
  context: AttemptContext,
): Promise<unknown> | WorkOutcome {
  try {
    const value = work(context)
    return pendingResult(value) ?? success(value)
  } catch (error) {
    return applicationFailure(error)
  }
}

// A plain value must close admission before start() returns. Read a foreign
// thenable's method once and invoke it in a promise job, as await would.
/** The promise that the work returned, or undefined if it returned a plain value. */
function pendingResult(value: unknown): Promise<unknown> | undefined {
  // Resolving wraps an instance of a subclass, whose own `then` could return anything.
  if (value instanceof Promise) return Promise.resolve(value)
  const then: unknown =
    value !== null && (typeof value === 'object' || typeof value === 'function')
      ? Reflect.get(value, 'then')
      : undefined
  if (typeof then !== 'function') return undefined
  return Promise.resolve().then(
    () =>
      new Promise((resolve, reject) => {
        Reflect.apply(then, value, [resolve, reject])
      }),
  )
}
