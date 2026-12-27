import type { Cancellation, CancellationScope } from '@resiliencejs/cancellation'
import type { Interrupted } from './outcome.js'

function interruptedBy({ source, reason }: Cancellation): Interrupted {
  return { kind: source === 'deadline' ? 'timeout' : 'cancelled', error: reason }
}

/**
 * How the scope was interrupted, if it was. Reading it enforces an expired
 * deadline even if its timer has yet to fire.
 */
export function interruption(scope: CancellationScope): Interrupted | undefined {
  const cancellation = scope.cancellation
  return cancellation && interruptedBy(cancellation)
}
