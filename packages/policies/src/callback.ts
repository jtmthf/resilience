import type { ExecutionContext } from '@resiliencejs/execution'
import { isInterrupted } from '@resiliencejs/execution/internal'

/** Judges a successful result. The value is unknown because a policy can run any work. */
export type ResultPredicate = (
  value: unknown,
  context: ExecutionContext,
) => boolean | PromiseLike<boolean>

type CallbackResult<T> =
  | { readonly kind: 'ready'; readonly value: Awaited<T> }
  | { readonly kind: 'pending'; readonly promise: Promise<Awaited<T>> }

type Cancellation = Pick<ExecutionContext, 'onCancel'>

/** Sequential callbacks need only one scope registration, even over unlimited retries. */
export function serialCancellation(context: ExecutionContext): Cancellation {
  let current: Parameters<ExecutionContext['onCancel']>[0] | undefined
  let isRegistered = false
  return {
    onCancel(interrupt): void {
      // The callback itself may have cancelled the scope before returning a promise.
      if (isInterrupted(context)) context.onCancel(interrupt)
      else {
        current = interrupt
        if (!isRegistered) context.onCancel((reason) => current?.(reason))
        isRegistered = true
      }
    },
  }
}

/**
 * Inspects what a policy callback returned, as the kernel does for work. A plain
 * value is ready at once, so using it costs no microtask. Waiting for a pending
 * one ends with the cancellation reason if its scope is interrupted first. The
 * callback can continue, so cleanup and quiescence wait until it finishes.
 */
export function inspectCallback<T>(returned: T, context: Cancellation): CallbackResult<T>
// Reading `then` loses the link to T. A value without the method is already
// awaited, and following the method yields what awaiting T would.
export function inspectCallback(returned: unknown, context: Cancellation): CallbackResult<unknown> {
  const settled = follow(returned)
  if (settled === undefined) return { kind: 'ready', value: returned }
  const finished = settled.then(
    () => {},
    () => {},
  )
  const promise = new Promise<unknown>((resolve, reject) => {
    settled.then(resolve, reject)
    context.onCancel((reason) => {
      reject(reason)
      // Holds back cleanup, which could release something the callback still uses.
      return finished
    })
  })
  return { kind: 'pending', promise }
}

/** Reads a foreign thenable's method once and invokes it in a promise job, as await would. */
function follow(returned: unknown): Promise<unknown> | undefined {
  if (returned instanceof Promise) return returned
  const then: unknown =
    returned !== null && (typeof returned === 'object' || typeof returned === 'function')
      ? Reflect.get(returned, 'then')
      : undefined
  if (typeof then !== 'function') return undefined
  return Promise.resolve().then(
    () =>
      new Promise((resolve, reject) => {
        Reflect.apply(then, returned, [resolve, reject])
      }),
  )
}
