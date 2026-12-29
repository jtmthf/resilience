import type { WaitOptions } from '../src/index.js'
import { lateScope } from './late-clock.js'

/** What the callers of {@link overdueCallers} did, read without awaiting any of them. */
export interface OverdueCallers {
  /** Makes every caller's deadline pass, without firing any timer. */
  readonly expire: () => void
  /** How deeply one listener ran inside another. A primitive that restarts the same work for each listener keeps this growing with the count. */
  readonly depth: () => number
  /** Each wait's rejection reason, its fulfillment value, or `pending` while it has yet to settle. */
  readonly outcomes: () => readonly unknown[]
}

/**
 * Callers whose deadlines pass without their timers firing, each running `use` from
 * the listener of its own abort. Reading the outcome never awaits the callers, so a
 * primitive whose listeners nest once per caller fails by measurement instead of by
 * overflowing the stack or never settling.
 */
// The count, the wait and the listener's use each play a different role.
// oxlint-disable-next-line max-params
export function overdueCallers(
  count: number,
  wait: (options: WaitOptions) => Promise<unknown>,
  use: () => void,
): OverdueCallers {
  const outcomes: unknown[] = Array.from({ length: count }, () => 'pending')
  const expires: (() => void)[] = []
  let depth = 0
  let deepest = 0
  for (let index = 0; index < count; index += 1) {
    const { scope, expire } = lateScope()
    expires.push(expire)
    scope.signal.addEventListener('abort', () => {
      deepest = Math.max(deepest, ++depth)
      use()
      depth--
    })
    void wait({ scope }).then(
      (value: unknown) => {
        outcomes[index] = value
      },
      (reason: unknown) => {
        outcomes[index] = reason
      },
    )
  }
  return {
    expire: () => {
      for (const expire of expires) expire()
    },
    depth: () => deepest,
    outcomes: () => outcomes,
  }
}
