import type { AttemptContext } from './context.js'

export type Work<T> = (context: AttemptContext) => T

// A plain value must close admission before start() returns. Read a foreign
// thenable's method once and invoke it in a promise job, as await would.
/** The promise that the work returned, or undefined if it returned a plain value. */
export function pendingResult(value: unknown): Promise<unknown> | undefined {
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
