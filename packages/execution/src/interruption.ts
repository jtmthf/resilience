import {
  createCancellationScope,
  type CancellationScope,
  type CancellationScopeOptions,
} from '@resilience/cancellation'
import type { Interrupted, Outcome } from './outcome.js'
import { whenCancelled } from './scope.js'

/**
 * How the scope was interrupted, if it was. Reading it enforces an expired
 * deadline even if its timer has yet to fire.
 */
export function interruption(scope: CancellationScope): Interrupted | undefined {
  const cancellation = scope.cancellation
  if (!cancellation) return undefined
  const { source, reason } = cancellation
  return { kind: source === 'deadline' ? 'timeout' : 'cancelled', error: reason }
}

/** Replaces any other result of an interrupted scope, but keeps an interruption it passes on. */
export function preferInterruption(
  scope: CancellationScope,
  outcome: Outcome<unknown>,
): Outcome<unknown> {
  const ended = interruption(scope)
  if (!ended) return outcome
  const isPassedOn =
    outcome.kind !== 'success' && outcome.kind === ended.kind && outcome.error === ended.error
  return isPassedOn ? outcome : ended
}

/** Resolves once the scope is interrupted, however long its work continues. */
export function untilInterrupted(scope: CancellationScope): Promise<Interrupted> {
  return new Promise((resolve) => {
    whenCancelled(scope, () => {
      const ended = interruption(scope)
      if (ended) resolve(ended)
    })
  })
}

/**
 * Bounds a wait by a new scope, which ends with it. An interruption beats any
 * result. Whatever `run` started can outlive the wait.
 */
export async function waitWithin<T>(
  limits: CancellationScopeOptions,
  run: (scope: CancellationScope) => Promise<T>,
): Promise<T | Interrupted> {
  const scope = createCancellationScope(limits)
  try {
    const before = interruption(scope)
    if (before) return before
    const result = await Promise.race([untilInterrupted(scope), run(scope)])
    // An expired deadline wins even if its timer has yet to fire.
    return interruption(scope) ?? result
  } finally {
    scope.dispose()
  }
}
