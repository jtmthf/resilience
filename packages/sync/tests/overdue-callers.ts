import { DeadlineExceededError } from '@resiliencejs/cancellation'
import { expect } from '@fixture/test-runner'
import type { WaitOptions } from '../src/index.js'
import { lateScope } from './late-clock.js'
import { microtasks } from './microtasks.js'

/** Enough overdue callers that nesting once per caller would overflow the stack in a longer queue. */
const count = 300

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
export function overdueCallers(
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

/**
 * Checks the callers of {@link overdueCallers} against what their nesting requires:
 * their listeners run one after another, whatever `use` does, and every caller
 * rejects with its own deadline. The single call from outside plays the caller that
 * starts the operation while every deadline has already passed.
 */
export async function expectOverdueCallersWithoutNesting(
  wait: (options: WaitOptions) => Promise<unknown>,
  use: () => void,
): Promise<void> {
  const callers = overdueCallers(wait, use)
  callers.expire()
  use()
  expect(callers.depth()).toBe(1)
  await microtasks(10)
  expect(callers.outcomes().every((reason) => DeadlineExceededError.is(reason))).toBe(true)
}
